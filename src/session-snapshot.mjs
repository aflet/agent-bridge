import path from 'node:path';
import { readJson, writeWorkerJson } from './jobs.mjs';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export function snapshotFile(dataRoot) {
  return path.join(dataRoot, 'session-snapshot.json');
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, 300) : '';
  const updateTime = raw.updateTime ?? null;
  const updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0;
  return {
    title,
    officialTitle: title,
    archived: raw.archived === true,
    pinned: raw.pinned === true,
    runState: typeof raw.runState === 'string' ? raw.runState.slice(0, 64) : '',
    updateTime,
    updatedAt,
  };
}

export function readSessionSnapshot(dataRoot) {
  const empty = { updatedAt: 0, lastAttemptAt: 0, sessions: {}, items: [] };
  if (!dataRoot) return empty;
  try {
    const value = readJson(snapshotFile(dataRoot));
    if (!value || typeof value !== 'object') return empty;
    const sessions = {};
    const source = value.sessions && typeof value.sessions === 'object' ? value.sessions : {};
    for (const [rawId, raw] of Object.entries(source)) {
      const id = rawId.toLowerCase();
      if (!uuid.test(id)) continue;
      const entry = normalizeEntry(raw);
      if (!entry) continue;
      sessions[id] = entry;
    }
    const items = Object.entries(sessions).map(([id, entry]) => ({ conversationId: id, id, ...entry }));
    return {
      updatedAt: Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
      lastAttemptAt: Number.isFinite(value.lastAttemptAt) ? value.lastAttemptAt : 0,
      sessions,
      items,
    };
  } catch {
    return empty;
  }
}

export function shouldSyncSnapshot(dataRoot, cooldownMs = 60_000, env = process.env) {
  if (!env?.ANTIGRAVITY_LS_ADDRESS || !env?.ANTIGRAVITY_CSRF_TOKEN) return false;
  if (!dataRoot) return false;
  const snapshot = readSessionSnapshot(dataRoot);
  const lastAttempt = Math.max(snapshot.lastAttemptAt || 0, snapshot.updatedAt || 0);
  return Date.now() - lastAttempt >= cooldownMs;
}

function updateTimeToMs(value) {
  if (Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function extractList(payload) {
  if (!payload || typeof payload !== 'object') return [];
  for (const key of ['conversations', 'items', 'results', 'sessions']) {
    const value = payload[key];
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object') {
      for (const nested of ['conversations', 'items', 'results', 'sessions']) {
        if (Array.isArray(value[nested])) return value[nested];
      }
    }
  }
  return Array.isArray(payload) ? payload : [];
}

/** @param {string} dataRoot @param {Record<string, string | undefined>} env */
export async function syncSessionSnapshot(dataRoot, env = process.env, options = {}) {
  if (!dataRoot || !env?.ANTIGRAVITY_LS_ADDRESS || !env?.ANTIGRAVITY_CSRF_TOKEN) return false;
  const cooldownMs = options.cooldownMs ?? 60_000;
  const previous = readSessionSnapshot(dataRoot);
  const lastAttempt = Math.max(previous.lastAttemptAt || 0, previous.updatedAt || 0);
  if (Date.now() - lastAttempt < cooldownMs) return false;
  const attemptAt = Date.now();
  const timeoutMs = options.timeoutMs ?? 3000;
  let sessions = previous.sessions;
  let updatedAt = previous.updatedAt;
  let succeeded = false;
  try {
    const response = await fetch(
      `http://${env.ANTIGRAVITY_LS_ADDRESS}/product.v1.ConversationService/ListConversations`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': env.ANTIGRAVITY_CSRF_TOKEN,
        },
        body: JSON.stringify({ pageSize: 100, includeArchived: true }),
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (response.ok) {
      const payload = await response.json();
      const merged = {};
      for (const raw of extractList(payload)) {
        if (!raw || typeof raw !== 'object') continue;
        const id = String(raw.conversationId ?? raw.id ?? '').toLowerCase();
        if (!uuid.test(id)) continue;
        const annotationTitle = typeof raw.annotations?.title === 'string' ? raw.annotations.title.trim() : '';
        const summary = typeof raw.state?.summary === 'string' ? raw.state.summary.trim() : '';
        const title = (annotationTitle || summary).slice(0, 300);
        const updateTime = raw.updateTime ?? raw.updatedAt ?? raw.update_time ?? raw.state?.updateTime ?? null;
        const updated = updateTimeToMs(updateTime) || updateTimeToMs(raw.updatedAt) || 0;
        merged[id] = {
          conversationId: id,
          title,
          officialTitle: title,
          archived: raw.annotations?.archived === true || raw.archived === true || raw.state?.archived === true,
          pinned: raw.annotations?.pinned === true || raw.pinned === true || raw.state?.pinned === true,
          runState: typeof (raw.runState ?? raw.state?.runState ?? raw.state?.status) === 'string'
            ? String(raw.runState ?? raw.state?.runState ?? raw.state?.status).slice(0, 64) : '',
          updateTime,
          updatedAt: updated,
        };
      }
      sessions = merged;
      updatedAt = attemptAt;
      succeeded = true;
    }
  } catch { /* Snapshot sync is best effort and must stay silent. */ }
  try {
    writeWorkerJson(snapshotFile(dataRoot), {
      updatedAt,
      lastAttemptAt: attemptAt,
      sessions,
    });
  } catch { /* A failed snapshot write must not affect routing. */ }
  return succeeded;
}
