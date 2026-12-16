import { writeFileSync } from 'node:fs';
import { readyFile, writesTestCode } from './test-writes.mjs';

// Cordis loads this module from a task-local --patch overlay.
export const name = 'executor-no-test-code';
export const inject = ['tools', 'llm'];

function prohibited(tool, input, scratch) {
  if (!input || typeof input !== 'object') return false;
  if (tool === 'pwsh') return writesTestCode('shell', input, scratch);
  if (tool === 'str_replace_editor' && input.command !== 'view') {
    return writesTestCode('edit', { path: input.path, content: input.new_str ?? input.file_text }, scratch);
  }
  if (tool === 'apply_patch') {
    const patch = input.input ?? input.patch;
    if (typeof patch !== 'string') return false;
    return patch.split(/^\*\*\* (?:Add File|Update File|Move to): /m).slice(1).some((section) => {
      const [file, ...lines] = section.split(/\r?\n/);
      const content = lines.filter((line) => line.startsWith('+')).join('\n');
      return writesTestCode('write', { path: file.trim(), content }, scratch);
    });
  }
  if (tool === 'write' || tool === 'edit') {
    return writesTestCode(tool, { path: input.file_path ?? input.path, content: input.content ?? input.new_string }, scratch);
  }
  return writesTestCode(tool, input, scratch);
}

export function apply(ctx, { noTestCode = true, maxOutputTokens } = {}) {
  // A per-request limit keeps the persistent provider catalog and other sessions intact.
  if (Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0) {
    ctx.on('agent/request', async ({ signal }, next) => {
      const call = await next();
      const model = await ctx.llm.resolveModelInfo(call.provider, call.model, signal);
      const maxTokens = Math.min(maxOutputTokens, model.defaultMaxTokens ?? Infinity, call.maxTokens ?? Infinity);
      return { ...call, maxTokens };
    });
  }
  if (!noTestCode) return;
  ctx.tools.guard((call) => {
    if (prohibited(call.name, call.arguments, import.meta.dirname)) {
      return 'This task prohibits writing test code, including temporary test pages and scripts. Check the final artifact directly or use an existing permitted check.';
    }
  });
  writeFileSync(new URL(readyFile, import.meta.url), '', { flag: 'wx' });
}
