import { execFile, spawn } from 'node:child_process';
import { constants, copyFileSync, createWriteStream, existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { cleanupJob, createScratch, loadJob, writeWorkerJson } from './jobs.mjs';
import { evaluateReport } from './outcome.mjs';
import { commandEvidence } from './acceptance.mjs';
import { applyProjectVerification, projectCommandEvidence, verifyProject } from './project-verifier.mjs';
import { plannedCheckEvidence, plannedCheckSummary, runPlannedChecks } from './planned-checks.mjs';
import { awaitSlot } from './queue.mjs';
import { activityTracker } from './progress.mjs';
import { dshStream, startDsh } from './dsh.mjs';
import { dshIssue, dshLogLine } from './dsh-errors.mjs';
import { engineName, harnessOptions } from './engines.mjs';
import { readyFile, writesTestCode } from '../skills/opencode-execute/guard/test-writes.mjs';
import { taskActivity } from './task-activity.mjs';

const launcher = fileURLToPath(new URL('../skills/opencode-execute/scripts/run-opencode.ps1', import.meta.url));
const guardPlugin = new URL('../skills/opencode-execute/guard', import.meta.url).href;
const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
const execFileAsync = promisify(execFile);

function taskConfig() {
  const raw = process.env.OPENCODE_CONFIG_CONTENT;
  let config;
  try {
    config = raw ? JSON.parse(raw) : {};
    if (!config || typeof config !== 'object' || Array.isArray(config) ||
        (config.plugins !== undefined && !Array.isArray(config.plugins))) throw new Error();
  } catch {
    throw new Error('无法合并 OpenCode 的 OPENCODE_CONFIG_CONTENT。请检查 JSON 配置和 plugins 列表。');
  }
  return JSON.stringify({ ...config, plugins: [...(config.plugins ?? []).filter((item) =>
    (typeof item === 'string' ? item : item?.package) !== guardPlugin), guardPlugin] });
}

// This process owns one child tree. Reconnecting MCP servers never terminate a PID read from disk.
async function run(job) {
  const active = { status: 'starting', ready: false, session: null, summary: '', problem: '', observedExecution: false };
  const harness = job.engine === 'dsh' ? dshStream() : null;
  const engine = engineName(job.engine);
  const activity = activityTracker(job.engine);
  const monitor = taskActivity(job, activity.state);
  const legacy = job.reviewOwner !== 'antigravity';
  const evidence = legacy ? commandEvidence(job.spec) : null;
  const projectEvidence = legacy && job.verifier ? projectCommandEvidence(job.verifier) : null;
  const managedEvidence = !legacy && job.managedChecks?.length ? plannedCheckEvidence(job) : null;
  let dirty = false;
  let child;
  let guardMarker;
  let verificationControl;
  function persistProgress() {
    writeWorkerJson(job.progress, {
      status: active.status, ready: active.ready, stopProblem: active.stopProblem,
      workerPid: process.pid, pid: child?.pid, updatedAt: Date.now(), activity: activity.state,
      ...(active.verifying && { verifying: true }),
    });
  }
  persistProgress();
  if (!harness) copyFileSync(job.planFile, job.attachmentPath, constants.COPYFILE_EXCL);
  try {
    const temp = createScratch(job);
    const env = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp, OPENCODE_TASK_TEMP: temp };
    if (job.maxOutputTokens != null && (!Number.isSafeInteger(job.maxOutputTokens) || job.maxOutputTokens <= 0)) {
      throw new Error('最大输出 Token 须为正整数。');
    }
    if (!harness && (job.noTestCode || job.maxOutputTokens != null)) {
      env.OPENCODE_CONFIG_CONTENT = taskConfig();
      env.AGENT_BRIDGE_NO_TEST_CODE = job.noTestCode ? '1' : '0';
      if (job.maxOutputTokens != null) env.AGENT_BRIDGE_OUTPUT_TOKENS = String(job.maxOutputTokens);
    }
    if (job.noTestCode) guardMarker = path.join(temp, readyFile);
    child = harness ? await startDsh({
      workspace: job.workspace, env, noTestCode: job.noTestCode, maxOutputTokens: job.maxOutputTokens,
      ...harnessOptions(job), stopRequested: () => existsSync(job.stopRequest),
      prompt: readFileSync(job.planFile, 'utf8') + '\n用简体中文简短汇报，只输出约定的逐行标签和交付路径。\n',
    }) : spawn('powershell.exe', [
      '-NoLogo', '-NoProfile', '-File', launcher,
      '-Workspace', job.workspace, '-PlanFile', job.planFile, '-AttachmentName', job.attachmentName, '-JsonOutput',
      ...(job.model ? ['-Model', job.model] : []),
      ...(job.noTestCode ? ['-NoTestCode'] : []),
      ...(!legacy ? ['-Planned'] : []),
    ], {
      cwd: job.workspace, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
  } catch (error) {
    cleanupJob(job, error);
    if (harness && existsSync(job.stopRequest)) {
      writeWorkerJson(job.result, { status: 'stopped', exitCode: null, finishedAt: Date.now(),
        cancelledBeforeStart: true, cleanupWarning: error.cleanupWarning });
      return;
    }
    throw error;
  }

  let modelError = false;
  let stderrTail = '';
  let summaryMessageId;
  let reportTooLong = false;
  const log = createWriteStream(job.logPath, { flags: 'a' });
  log.on('error', (error) => { active.logError = error.message; });
  function updateProgress() {
    try { persistProgress(); dirty = false; } catch (error) { active.logError = error.message; }
  }
  updateProgress();
  let heartbeat = Date.now();
  const control = setInterval(() => {
    if (active.observedExecution && monitor.read()) dirty = true;
    if (dirty || Date.now() - heartbeat >= 5000) {
      updateProgress();
      heartbeat = Date.now();
    }
    if (verificationControl) {
      if (!verificationControl.signal.aborted && existsSync(job.stopRequest)) {
        active.status = 'stopping';
        updateProgress();
        verificationControl.abort();
      }
      return;
    }
    if (active.stopTask || !existsSync(job.stopRequest) || !child.pid
        || child.exitCode !== null || child.signalCode !== null) return;
    active.status = 'stopping';
    active.stopProblem = undefined;
    updateProgress();
    active.stopTask = execFileAsync(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true, timeout: 8000,
    }).then(() => ({ stopped: true }), () => {
      if (child.exitCode === null && child.signalCode === null) {
        active.status = active.observedExecution ? 'running' : 'starting';
        active.stopProblem = '未能停止 ' + engine + '，任务仍在执行。请稍后重试。';
        try {
          rmSync(job.stopRequest, { force: true });
          active.stopTask = undefined;
        } catch (error) {
          active.logError = error.message;
        }
        updateProgress();
      }
      return { stopped: false };
    });
  }, 250);

  if (!harness) child.stdout.on('data', (chunk) => log.write(chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    if (!harness) log.write(chunk);
    stderrTail = (stderrTail + chunk).slice(-1600);
  });
  createInterface({ input: child.stdout }).on('line', (line) => {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (!event || typeof event !== 'object') return;
    if (harness) {
      log.write(dshLogLine(event, line) + '\n');
      event = harness.observe(event);
      if (!event) return;
    }
    evidence?.observe(event);
    projectEvidence?.observe(event);
    managedEvidence?.observe(event);
    if (activity.observe(event)) dirty = true;
    if (job.noTestCode && event.type === 'tool_use' && event.part?.state?.status === 'completed' &&
        writesTestCode(event.part.tool, event.part.state.input, job.scratch)) {
      activity.state.testViolation = true;
    }
    active.session ??= event.sessionID ?? event.sessionId ?? event.session_id ?? null;
    if (event.type === 'executor_ready') {
      active.ready = true;
      updateProgress();
      return;
    }
    if (!active.observedExecution && ['step_start', 'tool_use', 'text', 'step_finish', 'reasoning'].includes(event.type)) {
      active.observedExecution = true;
      active.ready = true;
      if (active.status === 'starting') {
        active.status = 'running';
        updateProgress();
      }
    }
    if (['step_start', 'tool_use'].includes(event.type)) {
      active.summary = '';
      reportTooLong = false;
    }
    if (event.type === 'text') {
      const fragment = event.part?.text ?? event.text;
      if (typeof fragment === 'string' && fragment.trim()) {
        const messageId = event.part?.messageID ?? event.part?.messageId ?? event.messageID ?? event.messageId;
        if (messageId && messageId !== summaryMessageId) {
          active.summary = '';
          reportTooLong = false;
          summaryMessageId = messageId;
        }
        const report = active.summary + fragment + '\n';
        if (report.length > 32_768) reportTooLong = true;
        active.summary = report.slice(-32_768);
      }
    }
    if (event.type === 'error') {
      modelError = true;
      // Harness can emit a generic error before the final provider code.
      if (!harness) active.problem ||= String(event.error?.data?.message ?? event.error?.message ?? engine + ' 报告了执行错误。').slice(0, 1600);
    }
  });
  child.on('error', (error) => {
    modelError = true;
    active.problem = error.message;
  });
  child.once('close', async (exitCode, signal) => {
    try {
      const stop = await active.stopTask;
      if (active.observedExecution) monitor.read(true);
      const harnessError = harness?.failure(exitCode, signal, stderrTail);
      if (harness && stderrTail.trim()) {
        log.write(JSON.stringify({ type: 'stderr', message: dshIssue(stderrTail) || '已省略 Harness 诊断原文。' }) + '\n');
      }
      active.exitCode = stop?.stopped ? null : exitCode;
      if (stop?.stopped) {
        active.status = 'stopped';
        active.problem = '';
        active.summary = '';
      } else if (exitCode !== 0 || signal || modelError || harnessError) {
        active.status = active.observedExecution ? 'failed' : 'startup_failed';
        active.problem ||= harnessError || (!harness && stderrTail.trim()) || engine + ' 进程异常退出。';
        if (harness) active.summary = '';
      } else if (guardMarker && !existsSync(guardMarker)) {
        active.status = 'failed';
        active.problem = engine + ' 未加载禁写测试代码的工具钩子，无法确认这项限制已生效。';
      } else if (activity.state.testViolation || monitor.problem()) {
        active.status = 'failed';
        active.problem = activity.state.testViolation ? '检测到已执行的工具违反禁写测试代码要求，请检查任务日志。' : monitor.problem();
        active.summary = '';
      } else {
        let outcome = reportTooLong
          ? { status: 'unknown', problem: '最终执行报告过长，请查看任务日志。' }
          : evaluateReport(job, active.summary, active.observedExecution, evidence?.results);
        if (projectEvidence && active.observedExecution && !reportTooLong && outcome.status !== 'failed') {
          verificationControl = new AbortController();
          active.verifying = true;
          updateProgress();
          if (existsSync(job.stopRequest)) verificationControl.abort();
          const verification = await verifyProject(job, outcome.artifacts, projectEvidence.value, verificationControl.signal,
            (record) => log.write(JSON.stringify(record) + '\n'));
          if (verificationControl.signal.aborted) {
            outcome = { ...outcome, status: 'stopped', problem: '', acceptance: undefined, projectVerification: verification };
          } else {
            outcome = applyProjectVerification(outcome, verification);
          }
        }
        if (managedEvidence && outcome.status === 'done') {
          verificationControl = new AbortController();
          active.verifying = true;
          updateProgress();
          if (existsSync(job.stopRequest)) verificationControl.abort();
          const verification = await runPlannedChecks(job, managedEvidence, outcome.artifacts, verificationControl.signal,
            (record) => log.write(JSON.stringify(record) + '\n'));
          outcome.projectVerification = verification;
          outcome.summary = [outcome.summary, ...verification.checks.map(plannedCheckSummary)].filter(Boolean).join('\n');
          if (verificationControl.signal.aborted) outcome.status = 'stopped';
          else if (verification.status === 'failed') {
            outcome.status = 'failed';
            outcome.problem = verification.message;
          }
        }
        Object.assign(active, outcome);
      }
    } catch (error) {
      active.status = 'unknown';
      active.problem = '处理执行结果时发生异常，请查看任务日志。';
      log.write(JSON.stringify({ type: 'verification_error', message: error.message }) + '\n');
    } finally {
      clearInterval(control);
      log.end();
      cleanupJob(job, active, { afterStop: active.status === 'stopped' });
    }
    const { status, session, problem, logError, cleanupWarning, artifacts, acceptance, projectVerification } = active;
    writeWorkerJson(job.result, { status, session, summary: active.summary.slice(0, 3200), problem, exitCode: active.exitCode,
      logError, cleanupWarning, artifacts, acceptance, projectVerification, activity: activity.state, finishedAt: Date.now() });
  });
}

const job = loadJob(process.argv[2]);
try {
  if (await awaitSlot(job)) {
    await run(job);
  } else {
    writeWorkerJson(job.result, { status: 'stopped', exitCode: null, finishedAt: Date.now(), cancelledBeforeStart: true });
  }
} catch (error) {
  writeWorkerJson(job.result, { status: 'startup_failed', exitCode: null, problem: error.message,
    cleanupWarning: error.cleanupWarning, finishedAt: Date.now() });
}
