import path from 'node:path';
import { mkdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { readJson, writeWorkerJson } from './jobs.mjs';
import { matchesBaseline, projectFingerprint, verifyProject } from './project-verifier.mjs';
import { toolExitCode } from './progress.mjs';
import { engineName } from './engines.mjs';

const shell = new Set(['shell', 'bash', 'powershell']);

export function plannedCheckEvidence(job) {
  const announced = new Set(job.managedChecks.flatMap(({ command, incremental }) => [
    command, ...(incremental ? [incremental.command] : []),
  ]));
  const seen = new Map();
  return {
    observe(event) {
      const part = event.part;
      const input = part?.state?.input;
      if (event.type !== 'tool_use' || !shell.has(part?.tool) || !announced.has(input?.command)) return;
      try {
        const directory = realpathSync(path.resolve(job.workspace, input.workdir ?? input.cwd ?? '.'));
        seen.set(commandKey(directory, input.command), toolExitCode(part));
      } catch { /* An invalid working directory cannot be matched to a managed check. */ }
    },
    get: (key) => seen.has(key) ? { exitCode: seen.get(key) } : undefined,
  };
}

function commandKey(directory, command) {
  return JSON.stringify([directory.toLowerCase(), command]);
}

function checkDirectory(job, check) {
  const directory = realpathSync(path.resolve(job.workspace, check.directory ?? '.'));
  const relative = path.relative(job.workspace, directory);
  if (relative === '..' || relative.startsWith('..' + path.sep) ||
      path.isAbsolute(relative) || !statSync(directory).isDirectory()) {
    throw new Error('检查目录须位于项目工作区内。');
  }
  return directory;
}

function savedCheck(job, workspace, command, reuse, baseline) {
  if (!reuse) return;
  const inputs = projectFingerprint(job.workspace, reuse.inputs);
  if (!inputs) return;
  const directory = path.resolve(job.directory, '..', '..', 'check-evidence');
  const identity = [job.workspace, workspace, command, reuse, baseline, process.env.PATH];
  const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const filename = path.join(directory, key + '.json');
  const outputs = () => projectFingerprint(job.workspace, reuse.outputs ?? []);
  return {
    read() {
      try {
        const record = readJson(filename);
        const current = outputs();
        if (record.inputs === inputs && current !== null && record.outputs === current) {
          return { status: 'passed', exitCode: 0, message: '输入和声明的产物与通过记录一致。' };
        }
      } catch { /* Missing or damaged evidence calls for a fresh check. */ }
    },
    invalidate() { rmSync(filename, { force: true }); },
    write() {
      const current = outputs();
      if (current === null || inputs !== projectFingerprint(job.workspace, reuse.inputs)) return;
      mkdirSync(directory, { recursive: true });
      writeWorkerJson(filename, { inputs, outputs: current });
    },
  };
}

export async function runPlannedChecks(job, evidence, artifacts, signal, log) {
  const completed = new Map();
  const checks = [];
  for (const check of job.managedChecks) {
    if (signal.aborted) break;
    let result;
    let mode = '完整';
    try {
      const workspace = checkDirectory(job, check);
      const incremental = check.incremental && matchesBaseline(job, check.incremental);
      const command = incremental ? check.incremental.command : check.command;
      mode = incremental ? '增量' : check.incremental ? '完整' : '执行';
      const key = commandKey(workspace, command);
      const saved = savedCheck(job, workspace, command, check.reuse, incremental ? check.incremental : undefined);
      const prior = completed.get(key) ?? saved?.read();
      const observed = evidence.get(key);
      if (prior) {
        result = prior;
        mode = '复用';
      } else if (observed) {
        // A matching engine tool event may precede other changes. Do not
        // run the same command again or claim it verified the final inputs.
        result = {
          status: 'unverified',
          exitCode: observed.exitCode,
          message: engineName(job.engine) + ' 已执行，需核对该结果对应的输入版本。',
        };
        mode = '已执行';
      } else {
        try { saved?.invalidate(); } catch { /* Evidence storage may be unavailable. */ }
        result = await verifyProject({ ...job, workspace, verifier: { command, timeoutSeconds: check.timeoutSeconds } },
          artifacts, undefined, signal, (entry) => log({ ...entry, check: check.name, mode }));
        if (result.status === 'passed' && !signal.aborted) {
          try { saved?.write(); } catch { /* A successful check is usable without persistence. */ }
        }
      }
      completed.set(key, result);
    } catch (error) {
      result = { status: 'unverified', message: '无法完成检查。' + error.message };
    }
    checks.push({ index: checks.length + 1, label: check.name, mode, status: result.status,
      exitCode: result.exitCode, durationMs: result.durationMs, message: result.message });
  }
  const status = checks.some((check) => check.status === 'failed') ? 'failed'
    : signal.aborted || checks.some((check) => check.status !== 'passed') ? 'unverified' : 'passed';
  const message = signal.aborted ? '计划检查已停止。'
    : status === 'passed' ? '计划检查通过 ' + checks.length + ' 项。'
      : status === 'failed' ? '计划检查存在失败项。' : '部分计划检查未核实。';
  return { source: 'local', status, message, checks };
}

export function plannedCheckSummary(check) {
  const status = { passed: '通过', failed: '失败', unverified: '未核实' }[check.status];
  const details = [check.mode, status,
    ...(Number.isInteger(check.exitCode) ? ['退出码 ' + check.exitCode] : []),
    ...(check.status !== 'passed' && check.message ? [check.message.slice(0, 180)] : []),
  ].join('，');
  return (check.status === 'passed' ? '检查 · ' : '[WARNING] 检查 · ') + check.label + '（' + details + '）';
}
