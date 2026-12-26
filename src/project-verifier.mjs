import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { toolExitCode } from './progress.mjs';

const maxOutput = 65_536;
const maxFiles = 24;
const maxBytes = 64 * 1024 * 1024;
const marker = '[VERIFY] ';
const shellTools = new Set(['shell', 'bash', 'powershell']);
const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');

function readReceipt(output) {
  const lines = output.split(/\r?\n/).filter((line) => line.startsWith(marker));
  if (!lines.length) return { present: false };
  if (lines.length !== 1) return { present: true };
  try {
    const data = JSON.parse(lines[0].slice(marker.length));
    const { checks } = data;
    if (!Array.isArray(checks) || checks.length < 1 || checks.length > 24) return { present: true };
    if (!checks.every((row) => row && typeof row.name === 'string' && row.name.trim() && row.name.length <= 120 &&
      ['passed', 'failed', 'skipped', 'unverified'].includes(row.status) &&
      (row.message === undefined || (typeof row.message === 'string' && row.message.length <= 500)))) return { present: true };
    if (new Set(checks.map((row) => row.name.trim())).size !== checks.length) return { present: true };
    return { present: true, data };
  } catch {
    return { present: true };
  }
}

// Track the tool event and its exit code, never a claim in the assistant reply.
export function projectCommandEvidence(verifier) {
  let observed;
  return {
    observe(event) {
      const part = event?.part;
      const state = part?.state;
      if (!verifier || event.type !== 'tool_use' || !shellTools.has(part?.tool) ||
          state?.input?.command !== verifier.command) return;
      observed = undefined;
      if (state.status !== 'completed' || typeof state.output !== 'string' || state.output.length > maxOutput) return;
      const exitCode = toolExitCode(part);
      const { data } = readReceipt(state.output);
      if (exitCode !== undefined && data) observed = { exitCode, data, cwd: state.input.workdir ?? state.input.cwd };
    },
    get value() { return observed; },
  };
}

function inside(root, file) {
  const rel = path.relative(root, file);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function fileKey(file) {
  return path.normalize(file).toLowerCase();
}

// Reuse requires bytes for every standalone deliverable. Bound the I/O and
// resolve links, so a claimed path cannot make the worker hash unrelated files.
function snapshot(job, files, allowEmpty = false) {
  if (!files.length || files.length > maxFiles) return null;
  try {
    const roots = [job.workspace, job.outputDirectory].flatMap((root) => {
      try {
        if (!root || /^[\\/]{2}/.test(root)) return [];
        const resolved = realpathSync(root);
        return /^[\\/]{2}/.test(resolved) ? [] : [resolved];
      }
      catch { return []; }
    });
    const hashes = new Map();
    let remaining = maxBytes;
    for (const file of files) {
      if (!/^[a-z]:[\\/]/i.test(file) || !roots.some((root) => inside(root, file))) return null;
      const resolved = realpathSync(file);
      if (!roots.some((root) => inside(root, resolved))) return null;
      const before = statSync(resolved);
      if (!before.isFile() || (!allowEmpty && !before.size) || before.size > remaining) return null;
      const fd = openSync(resolved, 'r');
      try {
        const opened = fstatSync(fd);
        if (opened.ino !== before.ino || opened.dev !== before.dev || opened.size !== before.size) return null;
        const hash = createHash('sha256');
        const bytes = Buffer.alloc(Math.min(before.size, 64 * 1024));
        let count = 0;
        while (count < before.size) {
          const n = readSync(fd, bytes, 0, Math.min(bytes.length, before.size - count), null);
          if (!n) return null;
          count += n;
          hash.update(bytes.subarray(0, n));
        }
        const after = fstatSync(fd);
        if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) return null;
        hashes.set(fileKey(file), hash.digest('hex'));
        remaining -= count;
      } finally {
        closeSync(fd);
      }
    }
    return hashes;
  } catch {
    return null;
  }
}

function matchesFiles(actual, records) {
  if (!actual || !Array.isArray(records) || records.length !== actual.size) return false;
  const seen = new Set();
  for (const entry of records) {
    if (!entry || typeof entry.path !== 'string' || !/^[a-z]:[\\/]/i.test(entry.path) ||
        typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(entry.sha256)) return false;
    const key = fileKey(entry.path);
    if (seen.has(key) || actual.get(key) !== entry.sha256.toLowerCase()) return false;
    seen.add(key);
  }
  return true;
}

function sameSnapshot(before, after) {
  return after?.size === before.size && [...before].every(([key, hash]) => after.get(key) === hash);
}

export function matchesBaseline(job, baseline) {
  const file = path.resolve(job.workspace, baseline.file);
  // The baseline must be readable from the project workspace.
  const hashes = snapshot({ workspace: job.workspace }, [file]);
  return hashes?.get(fileKey(file)) === baseline.sha256.toLowerCase();
}

export function projectFingerprint(workspace, files) {
  if (!files.length) return '';
  const hashes = snapshot({ workspace }, [...new Set(files.map((file) => path.resolve(workspace, file)))], true);
  return hashes && createHash('sha256').update(JSON.stringify([...hashes].sort())).digest('hex');
}

function result(source, status, message, extra = {}) {
  return { source, status, message, ...extra };
}

function verdict(source, exitCode, receipt, durationMs) {
  const details = { exitCode, durationMs };
  const checks = (receipt.data?.checks ?? []).map((row, index) => ({
    index: index + 1, label: row.name.trim(),
    status: row.status === 'skipped' ? 'unverified' : row.status,
    message: row.message?.trim() || (row.status === 'skipped' ? '此项未执行。' : ''),
  }));
  if (exitCode !== 0) {
    const message = '项目验收命令退出码 ' + exitCode + '。';
    if (!checks.some((row) => row.status === 'failed')) {
      checks.push({ index: checks.length + 1, label: '项目验收命令', status: 'failed', message });
    }
    return result(source, 'failed', message, { ...details, checks });
  }
  if (receipt.present && !receipt.data) return result(source, 'unverified', '无法读取有效的逐项验收报告。', details);
  if (!checks.length) checks.push({ index: 1, label: '项目验收命令', status: 'passed', message: '退出码 0。' });
  const failed = checks.find((row) => row.status === 'failed');
  if (failed) return result(source, 'failed', '项目验收第 ' + failed.index + ' 项未通过。', { ...details, checks });
  const pending = checks.find((row) => row.status === 'unverified');
  if (pending) return result(source, 'unverified', '项目验收第 ' + pending.index + ' 项无法确认。', { ...details, checks });
  return result(source, 'passed', '项目验收通过 ' + checks.length + ' 项。', { ...details, checks });
}

function launchVerifier(job, files, cancel) {
  const { command, timeoutSeconds } = job.verifier;
  const code = [
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    "$ErrorActionPreference = 'Stop'",
    'try {',
    '  Set-Location -LiteralPath ([Environment]::CurrentDirectory)',
    '  & {', command, '  }',
    '  if (-not $?) { exit 1 }',
    '  if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }',
    '} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }',
  ].join('\r\n');
  const child = spawn('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(code, 'utf16le').toString('base64'),
  ], {
    cwd: job.workspace, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env, TEMP: job.scratch, TMP: job.scratch, TMPDIR: job.scratch,
      OPENCODE_TASK_TEMP: job.scratch, OPENCODE_VERIFY_ARTIFACTS: JSON.stringify(files),
      OPENCODE_VERIFY_OUTPUT_DIRECTORY: job.outputDirectory,
    },
  });
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let interruption;
    let startError = false;
    const stop = (reason) => {
      if (interruption || child.exitCode !== null || child.signalCode !== null) return;
      interruption = reason;
      if (!child.pid) return;
      execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 8000 }, (error) => {
        if (error && child.exitCode === null && child.signalCode === null) child.kill();
      });
    };
    const abort = () => stop('stopped');
    const timer = setTimeout(() => stop('timeout'), timeoutSeconds * 1000);
    cancel.addEventListener('abort', abort, { once: true });
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout = (stdout + chunk).slice(-maxOutput); });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-maxOutput); });
    child.on('error', (error) => {
      startError = true;
      stderr = (stderr + error.message).slice(-maxOutput);
    });
    child.once('close', (exitCode) => {
      clearTimeout(timer);
      cancel.removeEventListener('abort', abort);
      resolve({ exitCode, stdout, stderr, startError, interruption });
    });
    if (cancel.aborted) abort();
  });
}

export async function verifyProject(job, artifacts, observed, cancel, log) {
  const files = artifacts ?? [];
  const before = snapshot(job, files);
  if (observed && typeof observed.data.workspace === 'string' &&
      path.isAbsolute(observed.data.workspace) && fileKey(observed.data.workspace) === fileKey(job.workspace) &&
      (observed.cwd === undefined || (typeof observed.cwd === 'string' && path.isAbsolute(observed.cwd) &&
        fileKey(observed.cwd) === fileKey(job.workspace))) &&
      matchesFiles(before, observed.data.artifacts)) {
    return verdict('reused', observed.exitCode, { present: true, data: observed.data });
  }
  if (cancel.aborted) return result('local', 'unverified', '项目验收已停止。');
  const startedAt = Date.now();
  const run = await launchVerifier(job, files, cancel);
  const durationMs = Date.now() - startedAt;
  log({ type: 'project_verification', ...run, durationMs });
  if (run.interruption === 'stopped') return result('local', 'unverified', '项目验收已停止。', { durationMs });
  if (run.interruption === 'timeout') return result('local', 'unverified', '项目验收超时，已请求结束命令。', { durationMs });
  if (run.startError || run.exitCode === null) return result('local', 'unverified', '无法完成本机验收命令，请查看任务日志。', { durationMs });
  const checked = verdict('local', run.exitCode, readReceipt(run.stdout), durationMs);
  if (before && !sameSnapshot(before, snapshot(job, files))) {
    return result('local', checked.status === 'failed' ? 'failed' : 'unverified',
      '验收期间交付文件发生变化，检查结果无法绑定最终文件。', { durationMs, exitCode: run.exitCode });
  }
  return checked;
}

export function applyProjectVerification(outcome, verification) {
  const update = { ...outcome, projectVerification: verification };
  if (outcome.status === 'failed' || verification.status === 'passed') return update;
  const failed = verification.status === 'failed';
  const { message } = verification;
  return {
    ...update, status: failed ? 'failed' : 'unknown', problem: message,
    acceptance: { ...outcome.acceptance, status: verification.status, message },
  };
}
