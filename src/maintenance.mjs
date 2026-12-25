import { existsSync, mkdirSync } from 'node:fs';
import { lstat, opendir, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readJson, writeJson } from './jobs.mjs';

const ticketSchema = z.uuid();
const day = 86_400_000;
const completed = new Set(['done', 'failed', 'startup_failed', 'stopped']);
export const retentionSchema = z.union([z.literal(0), z.literal(7), z.literal(30), z.literal(90)]);

async function* directories(root) {
  if (!existsSync(root) || !(await lstat(root)).isDirectory()) return;
  for await (const entry of await opendir(root)) {
    if (entry.isDirectory() && ticketSchema.safeParse(entry.name).success) yield entry.name;
  }
}

async function readRecord(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

// Read only task metadata for ordering. Results and plans are loaded for the requested page.
export async function historyPage(root, page, describe, options = {}) {
  const records = [];
  const conversationIds = [];
  const seenConversations = new Set();
  let unreadable = 0;
  async function readMetadata(ticket) {
    const file = path.join(root, ticket, 'task.json');
    try {
      const task = await readRecord(file);
      if (typeof task.workspace !== 'string') throw new Error('Invalid task');
      const createdAt = Number.isFinite(task.createdAt) ? task.createdAt : (await lstat(file)).mtimeMs;
      const conversationId = typeof task.conversationId === 'string' && task.conversationId.trim()
        ? task.conversationId.trim().toLowerCase() : '';
      records.push({ ticket, createdAt, workspace: task.workspace, conversationId });
    } catch {
      unreadable++;
    }
  }
  // Bound concurrent reads even for years of history. Only keep ordering
  // metadata in memory, never the full plans or logs for off-screen pages.
  const batch = [];
  for await (const ticket of directories(root)) {
    batch.push(readMetadata(ticket));
    if (batch.length === 8) await Promise.all(batch.splice(0));
  }
  await Promise.all(batch);
  records.sort((a, b) => b.createdAt - a.createdAt || b.ticket.localeCompare(a.ticket));
  for (const record of records) {
    if (!record.conversationId || seenConversations.has(record.conversationId)) continue;
    seenConversations.add(record.conversationId);
    conversationIds.push(record.conversationId);
  }
  const filter = typeof options?.conversationId === 'string' && options.conversationId.trim()
    ? options.conversationId.trim().toLowerCase() : '';
  const filtered = filter ? records.filter((record) => record.conversationId === filter) : records;
  const size = 8;
  const pages = Math.max(1, Math.ceil(filtered.length / size));
  page = Math.min(page, pages);
  const items = [];
  for (const { ticket, createdAt, workspace } of filtered.slice((page - 1) * size, page * size)) {
    try {
      items.push({ ticket, createdAt, ...describe(ticket, workspace) });
    } catch {
      items.push({ ticket, createdAt, status: 'unknown', problem: '这条任务记录不完整，无法读取详情。' });
    }
  }
  return { items, page, pages, total: filtered.length, unreadable, conversationIds };
}

export function logMaintenance(dataRoot, jobsRoot) {
  const policy = path.join(dataRoot, 'log-policy.json');
  const report = path.join(dataRoot, 'last-cleanup.json');
  let sweep;
  function retention() {
    // Invalid settings must never silently turn deletion back on.
    return existsSync(policy) ? retentionSchema.parse(readJson(policy).days) : 30;
  }
  function describe() {
    let last = null;
    try { if (existsSync(report)) last = readJson(report); } catch { /* Optional report. */ }
    return { days: retention(), last };
  }

  async function clean() {
    const days = retention();
    if (!days || !existsSync(jobsRoot)) return;
    const cutoff = Date.now() - days * day;
    const result = { days, removed: 0, bytes: 0, errors: 0 };
    for await (const ticket of directories(jobsRoot)) {
      const directory = path.join(jobsRoot, ticket);
      const log = path.join(directory, 'opencode.log');
      const outcome = path.join(directory, 'result.json');
      try {
        const logInfo = await lstat(log);
        if (!logInfo.isFile() || logInfo.mtimeMs >= cutoff) continue;
        const info = await lstat(outcome);
        if (!info.isFile() || info.mtimeMs >= cutoff) continue;
        const state = await readRecord(outcome);
        if (!completed.has(state.status) || (state.finishedAt != null &&
            (!Number.isFinite(state.finishedAt) || state.finishedAt >= cutoff))) continue;
        // Only remove the exact log under a real job directory. Recheck settings before deletion.
        const taskFile = path.join(directory, 'task.json');
        if (!(await lstat(directory)).isDirectory() || !(await lstat(taskFile)).isFile()) continue;
        const task = await readRecord(taskFile);
        if (typeof task.workspace !== 'string' || !path.isAbsolute(task.workspace)) continue;
        const current = await lstat(log);
        if (!current.isFile() || current.mtimeMs !== logInfo.mtimeMs || current.ino !== logInfo.ino) continue;
        if (retention() !== days) return;
        await unlink(log);
        result.removed++;
        result.bytes += current.size;
      } catch (error) {
        if (error.code !== 'ENOENT') result.errors++;
      }
    }
    writeJson(report, { ...result, checkedAt: Date.now() });
  }

  function run() {
    if (!sweep) sweep = clean().finally(() => { sweep = undefined; });
    return sweep;
  }
  async function configure(days) {
    if (days !== undefined) {
      mkdirSync(dataRoot, { recursive: true });
      writeJson(policy, { days: retentionSchema.parse(days) });
      if (sweep) await sweep.catch(() => {});
      await run();
    }
    return describe();
  }
  function schedule() {
    const check = () => run().catch(() => console.error('暂时无法检查过期日志，已保留未处理的文件。'));
    void check();
    setInterval(check, day).unref();
  }
  return { configure, schedule };
}
