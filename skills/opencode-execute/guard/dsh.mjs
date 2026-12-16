import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { denial, readyFile, recordActivity, writesTestCode } from './test-writes.mjs';

// Cordis loads this module from a task-local --patch overlay.
export const name = 'executor-no-test-code';
export const inject = ['tools', 'llm'];

const emit = event => recordActivity(import.meta.dirname, event);

// Restrict reuse to a single literal file and a known read-only command.
// A failed call or an edit always permits a fresh check.
function syntaxCheck(input) {
  if (typeof input?.command !== 'string' || input.cwd || input.workdir || input.run_in_background) return;
  const match = /^node(?:\.exe)?\s+--check\s+(?:"([^"$\x60\r\n]+)"|'([^'\r\n]+)'|([\w.:/\\-]+))$/i.exec(input.command.trim());
  if (!match) return;
  const source = match[1] ?? match[2] ?? match[3];
  if (!/\.[cm]?js$/i.test(source) || /^[/\\]{2}/.test(source)) return;
  try {
    const file = path.resolve(source);
    const stat = statSync(file);
    if (stat.isFile() && stat.size <= 4_194_304) {
      return file + '|' + createHash('sha256').update(readFileSync(file)).digest('hex');
    }
  } catch { /* Let Harness report inaccessible inputs. */ }
}

function observeHarness(ctx) {
  const pending = new Map();
  const passed = new Set();
  ctx.on('session/event', (session, { type, data }) => {
    if (type === 'subagent/catalog') {
      emit({ type: 'role', id: data.childId, name: data.name, role: data.label?.slice(0, 100) });
    } else if (type === 'tool/call' && data.name === 'pwsh') {
      let input = data.arguments;
      if (typeof input === 'string') {
        try { input = JSON.parse(input); } catch { return; }
      }
      const key = syntaxCheck(input);
      if (key) pending.set(session.id + '/' + data.callId, { input, key });
    } else if (type === 'tool/result' && pending.size) {
      const message = data.message;
      const id = session.id + '/' + message.toolCallId;
      const check = pending.get(id);
      if (!check) return;
      pending.delete(id);
      if (!data.error && !message.isError && data.meta?.cwd === process.cwd() && Array.isArray(message.content) &&
          message.content.every(part => part.type === 'text' && ['', '(no output)'].includes(part.text.trim())) &&
          syntaxCheck(check.input) === check.key) passed.add(check.key);
    }
  });
  ctx.on('subagent/start', ({ id, runId }) => emit({ type: 'start', id, runId }));
  ctx.on('subagent/end', ({ id, runId, stopReason }) => emit({ type: 'end', id, runId, stopReason }));
  emit({ type: 'observing' });
  return passed;
}

export function apply(ctx, { noTestCode = true, maxOutputTokens, observeTeam, disableTeam } = {}) {
  // A per-request limit keeps the persistent provider catalog and other sessions intact.
  if (Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0) {
    ctx.on('agent/request', async ({ signal }, next) => {
      const call = await next();
      const model = await ctx.llm.resolveModelInfo(call.provider, call.model, signal);
      const maxTokens = Math.min(maxOutputTokens, model.defaultMaxTokens ?? Infinity, call.maxTokens ?? Infinity);
      return { ...call, maxTokens };
    });
  }
  const passed = observeTeam && observeHarness(ctx);
  if (!noTestCode && !observeTeam && !disableTeam) return;
  ctx.tools.guard((call) => {
    if (disableTeam && ['subagent', 'subagent_fork'].includes(call.name)) {
      emit({ type: 'teamBlocked' });
      return 'Agent delegation is disabled for this task. Complete it yourself.';
    }
    if (noTestCode && writesTestCode(call.name, call.arguments, import.meta.dirname)) {
      emit({ type: 'testBlocked' });
      return denial;
    }
    if (passed?.size && call.name === 'pwsh' && passed.has(syntaxCheck(call.arguments))) {
      emit({ type: 'repeatBlocked' });
      return 'Syntax already checked successfully on this unchanged file. Reuse that result.';
    }
  });
  if (noTestCode) writeFileSync(new URL(readyFile, import.meta.url), '', { flag: 'wx' });
}
