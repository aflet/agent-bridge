import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { processIsRunning, readJson, writeSharedJson, writeWorkerJson } from './jobs.mjs';

export const defaultLimit = 3;
export const maxLimit = 8;

// Configured output folders may not exist yet. Resolve the nearest real ancestor
// so that alternate spellings and junctions use the same local reservation.
function directoryKey(directory) {
  const absolute = path.resolve(directory);
  let ancestor = absolute;
  while (!existsSync(ancestor) && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor);
  const resolved = existsSync(ancestor) ? realpathSync.native(ancestor) : ancestor;
  return path.resolve(resolved, path.relative(ancestor, absolute)).toLowerCase();
}

export function resources(task) {
  return [...new Set([task.workspace, task.outputDirectory].filter(Boolean).map(directoryKey))];
}

// A busy project must not occupy an unused slot or prevent other projects from starting.
export function admission(tasks, ticket, limit) {
  const running = tasks.filter((item) => item.admitted);
  const busy = new Set(running.flatMap((item) => item.resources));
  let free = limit - running.length;
  let position = 0;
  for (const item of tasks) {
    if (item.admitted) continue;
    position++;
    const conflict = item.resources.some((key) => busy.has(key));
    const canStart = free > 0 && !conflict;
    if (item.ticket === ticket) return { position: canStart ? 0 : position, conflict };
    if (canStart) {
      free--;
      for (const key of item.resources) busy.add(key);
    }
  }
  throw new Error('任务排队记录丢失。');
}

export async function saveConcurrency(dataRoot, limit) {
  mkdirSync(dataRoot, { recursive: true });
  await writeSharedJson(path.join(dataRoot, 'concurrency.json'), { limit });
}

export function concurrency(dataRoot) {
  const file = path.join(dataRoot, 'concurrency.json');
  const saved = existsSync(file) ? readJson(file).limit : defaultLimit;
  if (!Number.isInteger(saved) || saved < 1 || saved > maxLimit) throw new Error('请重新设置并发任务上限。');
  return saved;
}

// Only the small live index is scanned on each refresh. Completed records stay under jobs/.
export function liveTasks(dataRoot) {
  const root = path.join(dataRoot, 'active');
  if (!existsSync(root)) return [];
  const tasks = [];
  for (const file of readdirSync(root)) {
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.json$/i.test(file)) continue;
    const ticket = file.slice(0, -5);
    const marker = path.join(root, file);
    const directory = path.join(dataRoot, 'jobs', ticket);
    try {
      if (existsSync(path.join(directory, 'result.json'))) continue;
      let entry;
      try {
        entry = readJson(marker);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        // A damaged or obsolete marker must not block unrelated jobs.
        const progress = path.join(directory, 'progress.json');
        if (!existsSync(progress)) continue;
        const last = readJson(progress);
        entry = { workerPid: last.workerPid, admitted: last.status !== 'queued', createdAt: last.updatedAt };
      }
      if (!processIsRunning(entry.workerPid)) {
        // A launcher may outlive its worker. Keep its slot until it has actually exited.
        const progress = path.join(directory, 'progress.json');
        if (!existsSync(progress) || !processIsRunning(readJson(progress).pid)) {
          rmSync(marker, { force: true });
          continue;
        }
      }
      const keys = Array.isArray(entry.resources) && entry.resources.length && entry.resources.every((key) => typeof key === 'string')
        ? entry.resources : resources(readJson(path.join(directory, 'task.json')));
      tasks.push({ ticket, createdAt: entry.createdAt, admitted: entry.admitted, resources: keys });
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) {
        throw new Error('无法读取活动任务记录，请检查插件数据目录。');
      }
    }
  }
  return tasks.sort((a, b) => a.createdAt - b.createdAt || a.ticket.localeCompare(b.ticket));
}

// Windows grants just one process the first pipe instance. The OS releases it on exit.
// A short-lived mutex for local check-and-publish operations. No data is exchanged.
export async function withProcessLock(name, action) {
  const lock = createServer((connection) => connection.destroy());
  const held = await new Promise((resolve, reject) => {
    lock.once('error', (error) => error.code === 'EADDRINUSE' ? resolve(false) : reject(error));
    lock.listen({ path: name, exclusive: true }, () => resolve(true));
  });
  if (!held) return;
  try { return await action(); } finally { lock.close(); }
}

export async function awaitSlot(job) {
  const dataRoot = realpathSync(path.dirname(path.dirname(job.directory)));
  const hash = createHash('sha256').update(dataRoot.toLowerCase()).digest('hex');
  const name = '\\\\.\\pipe\\opencode-executor-' + hash;
  const root = path.join(dataRoot, 'active');
  mkdirSync(root, { recursive: true });
  const marker = path.join(root, job.ticket + '.json');
  const entry = { createdAt: job.createdAt, workerPid: process.pid, admitted: false, resources: resources(job) };
  writeWorkerJson(marker, entry);
  process.once('exit', () => {
    try { rmSync(marker, { force: true }); } catch { /* A later scan ignores finished jobs. */ }
  });
  let previous;
  let savedAt = 0;
  while (!existsSync(job.stopRequest)) {
    const rank = await withProcessLock(name, () => {
      const tasks = liveTasks(dataRoot);
      const slot = admission(tasks, job.ticket, concurrency(dataRoot));
      if (!slot.position) writeWorkerJson(marker, { ...entry, admitted: true });
      return slot;
    });
    if (rank?.position === 0) return !existsSync(job.stopRequest);
    if (rank && (previous?.position !== rank.position || previous.conflict !== rank.conflict || Date.now() - savedAt >= 5000)) {
      previous = rank;
      savedAt = Date.now();
      writeWorkerJson(job.progress, { status: 'queued', ...rank, workerPid: process.pid, updatedAt: savedAt });
    }
    await delay(rank ? 450 + Math.random() * 100 : 30 + Math.random() * 70);
  }
  return false;
}
