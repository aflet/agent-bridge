import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { engineIds } from './engines.mjs';

export function processIsRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function stageJson(file, data) {
  const staging = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(staging, JSON.stringify(data), { flag: 'wx' });
    return staging;
  } catch (error) {
    if (error.code !== 'EEXIST') rmSync(staging, { force: true });
    throw error;
  }
}

export function writeJson(file, data, replace = renameSync) {
  const staging = stageJson(file, data);
  try {
    replace(staging, file);
  } finally {
    rmSync(staging, { force: true });
  }
}

function isWindowsSharingError(error) {
  return process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(error.code);
}

function sharingDelay(error, attempt) {
  if (attempt >= 5 || !isWindowsSharingError(error)) throw error;
  return 10 * 2 ** attempt;
}

// Let the MCP server handle other requests while workers finish reading the
// previous setting. Retry the same file replacement without rewriting the data.
export async function writeSharedJson(file, data) {
  const staging = stageJson(file, data);
  try {
    for (let attempt = 0; ; attempt++) {
      try { return renameSync(staging, file); }
      catch (error) { await delay(sharingDelay(error, attempt)); }
    }
  } finally {
    rmSync(staging, { force: true });
  }
}

// Only the dedicated job process blocks. Keep the old record readable and retry
// the same atomic rename, never the task itself, when Windows temporarily locks it.
const pause = new Int32Array(new SharedArrayBuffer(4));
function replaceWorkerRecord(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      Atomics.wait(pause, 0, 0, sharingDelay(error, attempt));
    }
  }
}

export function writeWorkerJson(file, data) {
  writeJson(file, data, replaceWorkerRecord);
}

export function loadJob(directory) {
  const ticket = path.basename(directory);
  const taskFile = path.join(directory, 'task.json');
  if (!existsSync(taskFile)) throw new Error('这张执行卡片的任务记录找不到。');
  const task = readJson(taskFile);
  const engine = task.engine === undefined ? 'opencode' : task.engine;
  if (!engineIds.includes(engine)) throw new Error('任务记录中的执行引擎不可用。');
  const attachmentName = '.opencode-handoff-' + ticket.replaceAll('-', '') + '.md';
  return {
    ...task, engine, ticket, directory, attachmentName,
    attachmentPath: path.join(task.workspace, attachmentName),
    planFile: path.join(directory, 'plan.md'),
    decision: path.join(directory, 'decision'),
    progress: path.join(directory, 'progress.json'),
    result: path.join(directory, 'result.json'),
    stopRequest: path.join(directory, 'stop.request'),
    logPath: path.join(directory, 'opencode.log'),
    scratch: path.join(directory, 'temp'),
    scratchOwner: path.join(directory, 'temp-owner.json'),
  };
}

// Keep the original identity in the worker as well as the cleanup record.
const scratchOwners = new WeakMap();

// Each job gets an exclusive directory. Never accept a cleanup path from the CLI or the plan.
function scratchIdentity(job) {
  const dir = lstatSync(job.scratch, { bigint: true, throwIfNoEntry: false });
  if (!dir) return undefined;
  if (!dir.isDirectory() || dir.isSymbolicLink() || !dir.ino ||
      realpathSync(job.scratch) !== path.join(realpathSync(job.directory), 'temp')) return null;
  return [job.ticket, dir.dev, dir.ino, dir.birthtimeNs].join('-');
}

export function createScratch(job) {
  mkdirSync(job.scratch);
  const identity = scratchIdentity(job);
  if (!identity) throw new Error('无法确认任务临时目录。');
  writeFileSync(job.scratchOwner, JSON.stringify({ identity }), { flag: 'wx' });
  scratchOwners.set(job, identity);
  return job.scratch;
}

export function ownsScratch(job) {
  const identity = scratchOwners.get(job);
  return Boolean(identity && identity === scratchIdentity(job) && readJson(job.scratchOwner).identity === identity);
}

export function cleanupScratch(job, { afterStop = false } = {}) {
  scratchOwners.delete(job);
  // After taskkill, Windows can still hold handles to the task's scratch files.
  // Only the finished worker waits, and it checks ownership on every attempt.
  const retryDelays = afterStop && process.platform === 'win32' ? [250, 500, 1000, 2000, 2500] : [];
  for (let attempt = 0; ; attempt++) {
    try {
      if (!lstatSync(job.scratchOwner, { throwIfNoEntry: false })) return;
      const identity = scratchIdentity(job);
      if (identity !== undefined) {
        if (!identity || readJson(job.scratchOwner).identity !== identity) {
          throw new Error('任务临时目录已改变，已保留，请手动检查。');
        }
        rmSync(job.scratch, { recursive: true, force: true, maxRetries: retryDelays.length ? 0 : 4, retryDelay: 100 });
      }
      rmSync(job.scratchOwner, { force: true });
      return;
    } catch (error) {
      if (!isWindowsSharingError(error) || attempt >= retryDelays.length) throw error;
      Atomics.wait(pause, 0, 0, retryDelays[attempt]);
    }
  }
}

export function cleanupJob(job, record, options) {
  const problems = [];
  for (const clean of [() => cleanupAttachment(job), () => cleanupScratch(job, options)]) {
    try { clean(); } catch (error) { problems.push(error.message); }
  }
  if (problems.length) record.cleanupWarning = '部分任务临时文件已保留。' + problems.join(' ');
}

// A user may have edited or replaced the file during execution. Only remove our own copy.
export function cleanupAttachment(job) {
  // Only pre-ACP workers created workspace attachments.
  if (job.engine !== 'opencode' || Number(job.pluginVersion?.split('.')[0]) >= 5) return;
  if (!existsSync(job.attachmentPath)) return;
  const file = lstatSync(job.attachmentPath);
  if (file.isFile() && file.size === lstatSync(job.planFile).size
      && readFileSync(job.attachmentPath).equals(readFileSync(job.planFile))) {
    rmSync(job.attachmentPath, { force: true });
  }
}
