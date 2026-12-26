import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readJson, writeJson } from './jobs.mjs';

export function executionSelection(config) {
  const { engine } = config;
  if (engine === 'dsh') return { engine, model: config.dshModel || '', effort: config.dshEffort || '' };
  if (engine === 'claude') return { engine, model: config.claudeModel || '', effort: config.claudeEffort || '' };
  const [model, effort = ''] = (config.model || '').split('#');
  return { engine, model, effort };
}

// Pending plans are never jobs. In particular the queue and crash recovery
// must not be able to start a worker for an unanswered prompt.
export function executionChoices(root, jobsRoot) {
  const folder = path.join(root, 'execution-choices');
  const file = ticket => path.join(folder, ticket + '.json');
  const started = ticket => existsSync(path.join(jobsRoot, ticket, 'decision'));
  const lifetime = 30 * 60_000;
  function read(ticket) {
    try {
      const record = readJson(file(ticket));
      if (record.status === 'awaiting_confirmation' && record.expiresAt <= Date.now()) {
        return { ticket, status: 'expired', engine: record.engine };
      }
      return record;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  // Serialize the very short check-and-publish step across MCP processes.
  // Never hold this lock while loading models, waiting for the user or a worker.
  async function locked(ticket, change) {
    mkdirSync(folder, { recursive: true });
    const lock = file(ticket) + '.lock';
    for (let attempt = 0; ; attempt++) {
      try { mkdirSync(lock); break; }
      catch (error) {
        if (error.code !== 'EEXIST' || attempt >= 50) throw error;
        await delay(20);
      }
    }
    try { return change(); }
    finally { rmdirSync(lock); }
  }

  function prepare(ticket, task, options, requestId) {
    return locked(ticket, () => {
      if (started(ticket)) return;
      const current = read(ticket);
      if (current?.status === 'awaiting_confirmation') {
        // Replayed handoffs may rephrase the plan or append checks. The
        // original prompt and its frozen task must stay paired until decided.
        if (current.task.workspace.toLowerCase() !== task.workspace.toLowerCase() ||
            current.task.conversationId !== task.conversationId) {
          throw new Error('这次委托的编号已属于其他会话或工作区。');
        }
        return current;
      }
      if (current && !task.retryOf) return current;
      // Keep the host request ID on the pending record so a reconnected
      // card can identify its own folded group without scanning old runs.
      const record = { ticket, requestId, task, engine: options.engine, options, token: randomUUID(),
        expiresAt: Date.now() + lifetime, status: 'awaiting_confirmation' };
      writeJson(file(ticket), record);
      return record;
    });
  }

  function requirePending(ticket, token) {
    const record = read(ticket);
    if (record?.status !== 'awaiting_confirmation' || record.token !== token || started(ticket)) {
      throw new Error('本次确认已失效或已处理。请刷新任务状态。');
    }
    return record;
  }

  function decide(ticket, token, launch) {
    return locked(ticket, () => {
      const record = requirePending(ticket, token);
      if (!launch) {
        const cancelled = { ticket, status: 'cancelled', engine: record.engine };
        writeJson(file(ticket), cancelled);
        return cancelled;
      }
      const result = launch(record);
      if (started(ticket)) rmSync(file(ticket), { force: true });
      return result;
    });
  }

  // Discard abandoned plans on the next startup. Keep a small receipt so
  // reopening an old chat cannot turn a cancellation into another request.
  if (existsSync(folder)) {
    for (const entry of readdirSync(folder)) {
      if (!/^[a-f0-9-]{36}\.json$/i.test(entry)) continue;
      const ticket = entry.slice(0, -5);
      try {
        if (Date.now() - statSync(file(ticket)).mtimeMs < lifetime) continue;
        void locked(ticket, () => {
          const record = read(ticket);
          if (!record) return;
          if (started(ticket) || Date.now() - statSync(file(ticket)).mtimeMs > 30 * 86400_000) {
            rmSync(file(ticket), { force: true });
          } else if (record.status === 'expired' && readJson(file(ticket)).task) writeJson(file(ticket), record);
        }).catch(() => {});
      } catch { /* Another host may already have handled this prompt. */ }
    }
  }
  return { prepare, read, started, requirePending, decide };
}
