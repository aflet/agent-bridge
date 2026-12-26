import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { cleanupJob, createScratch, loadJob, writeWorkerJson } from './jobs.mjs';
import { evaluateReport } from './outcome.mjs';
import { commandEvidence } from './acceptance.mjs';
import { applyProjectVerification, projectCommandEvidence, verifyProject } from './project-verifier.mjs';
import { plannedCheckEvidence, plannedCheckSummary, runPlannedChecks } from './planned-checks.mjs';
import { preflight } from './working-paths.mjs';
import { probeCommand } from './command-probe.mjs';
import { awaitSlot } from './queue.mjs';
import { activityTracker, startupTimer } from './progress.mjs';
import { runAcp } from './acp.mjs';
import { claudeHook } from './claude.mjs';
import { writesTestCode } from '../skills/opencode-execute/guard/test-writes.mjs';
import { taskActivity } from './task-activity.mjs';

async function run(job) {
  const active = { status: 'starting', ready: false, session: null, summary: '', problem: '', observedExecution: false };
  const activity = activityTracker(job.engine);
  const advanceStartup = startupTimer(activity.state);
  const monitor = taskActivity(job, activity.state);
  const legacy = job.reviewOwner !== 'antigravity';
  const evidence = legacy ? commandEvidence(job.spec) : null;
  const projectEvidence = legacy && job.verifier ? projectCommandEvidence(job.verifier) : null;
  const managedEvidence = !legacy && job.managedChecks?.length ? plannedCheckEvidence(job) : null;
  let dirty = false;
  let child;
  let sandboxFailure = false;
  const controller = new AbortController();
  function persistProgress() {
    writeWorkerJson(job.progress, {
      status: active.status, ready: active.ready,
      workerPid: process.pid, pid: child?.pid, updatedAt: Date.now(), activity: activity.state,
      ...(active.verifying && { verifying: true }),
    });
  }
  persistProgress();
  let log;
  function updateProgress() {
    try { persistProgress(); dirty = false; } catch (error) { active.logError = error.message; }
  }
  let heartbeat = Date.now();
  const control = setInterval(() => {
    if (active.observedExecution && monitor.read()) dirty = true;
    if (dirty || Date.now() - heartbeat >= 5000) {
      updateProgress();
      heartbeat = Date.now();
    }
    if (!controller.signal.aborted && existsSync(job.stopRequest)) {
      active.status = 'stopping';
      updateProgress();
      controller.abort();
    }
  }, 250);

  function observe(event) {
    evidence?.observe(event);
    projectEvidence?.observe(event);
    managedEvidence?.observe(event);
    if (activity.observe(event)) dirty = true;
    if (job.noTestCode && event.type === 'tool_use' && event.part?.state?.status === 'completed' &&
        writesTestCode(event.part.tool, event.part.state.input, job.scratch)) {
      activity.state.testViolation = true;
    }
    if (event.type === 'executor_ready') {
      advanceStartup('ready');
      active.ready = true;
      active.session = event.sessionId;
      updateProgress();
    } else if (!active.observedExecution) {
      active.observedExecution = true;
      if (active.status === 'starting') active.status = 'running';
      updateProgress();
    }
    if (event.type === 'tool_use') {
      const { tool, state } = event.part;
      if (job.engine === 'dsh' && ['powershell', 'shell', 'bash'].includes(tool)) {
        if (state.status === 'error' && /windows-acl workspace grant failed|SetNamedSecurityInfoW failed \(Win32 5\)/i.test(state.output ?? '')) {
          sandboxFailure = true;
        } else if (state.status === 'completed' && !state.exitCode) sandboxFailure = false;
      }
      log.write(JSON.stringify({ type: 'tool', tool, status: state.status, exitCode: state.exitCode }) + '\n');
    }
  }

  try {
    const temp = createScratch(job);
    const env = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp, OPENCODE_TASK_TEMP: temp };
    if (job.maxOutputTokens != null && (!Number.isSafeInteger(job.maxOutputTokens) || job.maxOutputTokens <= 0)) {
      throw new Error('最大输出 Token 须为正整数。');
    }
    if (existsSync(job.stopRequest)) controller.abort();
    if (job.realOutput) {
      await probeCommand(job.workspace, { signal: controller.signal });
      preflight(job, false);
    }
    const response = await runAcp(job, { env, signal: controller.signal, observe,
      onStage(stage) {
        advanceStartup(stage);
        updateProgress();
      },
      onChild(agent) {
        child = agent;
        log = createWriteStream(job.logPath, { flags: 'a' });
        log.on('error', error => { active.logError = error.message; });
        updateProgress();
      },
      prompt: readFileSync(job.planFile, 'utf8') + '\n用简体中文简短汇报，只输出约定的逐行标签和交付路径。\n',
    });
    active.exitCode = response.exitCode;
    monitor.read(true);
    if (response.stopped) {
      active.status = 'stopped';
    } else if (sandboxFailure) {
      active.status = 'failed';
      active.problem = 'Harness 无法为工作目录设置 Windows 沙箱权限，命令未执行。请更换有权限的工程目录或执行器 · ' + job.workspace;
    } else if (response.problem) {
      active.status = active.ready ? 'failed' : 'startup_failed';
      active.problem = response.problem;
    } else if (activity.state.testViolation || monitor.problem()) {
      active.status = 'failed';
      active.problem = activity.state.testViolation ? '检测到已执行的工具违反禁写测试代码要求，请检查任务日志。' : monitor.problem();
    } else {
      active.summary = response.text;
      log.write(JSON.stringify({ type: 'report', text: response.text, tooLong: response.tooLong }) + '\n');
      let outcome = response.tooLong
        ? { status: 'unknown', problem: '最终执行报告过长，请查看任务日志。' }
        : evaluateReport(job, active.summary, active.observedExecution, evidence?.results);
      if (projectEvidence && active.observedExecution && !response.tooLong && outcome.status !== 'failed') {
        active.verifying = true;
        updateProgress();
        if (existsSync(job.stopRequest)) controller.abort();
        const verification = await verifyProject(job, outcome.artifacts, projectEvidence.value, controller.signal,
          (record) => log.write(JSON.stringify(record) + '\n'));
        if (controller.signal.aborted) {
          outcome = { ...outcome, status: 'stopped', problem: '', acceptance: undefined, projectVerification: verification };
        } else {
          outcome = applyProjectVerification(outcome, verification);
        }
      }
      if (managedEvidence && outcome.status === 'done') {
        active.verifying = true;
        updateProgress();
        if (existsSync(job.stopRequest)) controller.abort();
        const verification = await runPlannedChecks(job, managedEvidence, outcome.artifacts, controller.signal,
          (record) => log.write(JSON.stringify(record) + '\n'));
        outcome.projectVerification = verification;
        outcome.summary = [outcome.summary, ...verification.checks.map(plannedCheckSummary)].filter(Boolean).join('\n');
        if (controller.signal.aborted) outcome.status = 'stopped';
        else if (verification.status === 'failed') {
          outcome.status = 'failed';
          outcome.problem = verification.message;
        }
      }
      if (response.permissionProblem && ['failed', 'unknown'].includes(outcome.status)) {
        outcome.problem = [response.permissionProblem, outcome.problem].filter(Boolean).join('\n');
      }
      Object.assign(active, outcome);
    }
  } catch (error) {
    active.status = controller.signal.aborted ? 'stopped' : active.ready ? 'unknown' : 'startup_failed';
    active.exitCode ??= null;
    if (active.status !== 'stopped') active.problem = active.ready ? '处理执行结果时发生异常，请查看任务日志。' : error.message;
  } finally {
    clearInterval(control);
    // Covers errors before the ACP process was created. A settled timer is immutable.
    advanceStartup('interrupted');
    log?.end(JSON.stringify({ type: 'result', status: active.status, problem: active.problem,
      startup: activity.state.startup, testBlocked: activity.state.testBlocked }) + '\n');
    cleanupJob(job, active, { afterStop: active.status === 'stopped' });
  }
  const { status, session, problem, logError, cleanupWarning, artifacts, acceptance, projectVerification } = active;
  writeWorkerJson(job.result, { status, session, summary: active.summary.slice(0, 3200), problem, exitCode: active.exitCode,
    ...(status === 'stopped' && !active.ready && { cancelledBeforeStart: true }),
    logError, cleanupWarning, artifacts, acceptance, projectVerification, activity: activity.state, finishedAt: Date.now() });
}

if (process.argv[2] === '--claude-hook') {
  try { await claudeHook(); } catch { process.exitCode = 2; }
} else {
  const job = loadJob(process.argv[2]);
  try {
    if (await awaitSlot(job)) {
      if (job.realOutput) preflight(job);
      await run(job);
    } else {
      writeWorkerJson(job.result, { status: 'stopped', exitCode: null, finishedAt: Date.now(), cancelledBeforeStart: true });
    }
  } catch (error) {
    writeWorkerJson(job.result, { status: 'startup_failed', exitCode: null, problem: error.message,
      cleanupWarning: error.cleanupWarning, finishedAt: Date.now() });
  }
}
