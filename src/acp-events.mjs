import { toolExitCode } from './progress.mjs';

const kinds = { execute: 'shell', read: 'read', edit: 'edit', search: 'grep', fetch: 'webfetch', think: 'reasoning' };

function toolName(call) {
  const name = (call._meta?.claudeCode?.toolName ?? call.title)?.toLowerCase?.();
  if (name === 'pwsh') return 'powershell';
  if (/^(bash|shell|powershell|read|write|edit|apply_patch|str_replace_editor|task|list|question|glob|grep|webfetch|websearch|todowrite|subagent|subagent_fork|wait_agent|team_task_create|list_agents)$/.test(name)) return name;
  return Object.hasOwn(kinds, call.kind) ? kinds[call.kind] : 'other';
}

function toolPart(call) {
  const tool = toolName(call);
  const raw = call.rawOutput;
  const text = call.content?.filter(block => block.type === 'content' && block.content?.type === 'text')
    .map(block => block.content.text).join('\n');
  const output = typeof raw === 'string' ? raw : typeof raw?.output === 'string' ? raw.output : text;
  const state = {
    status: call.status === 'completed' ? 'completed' : call.status === 'failed' ? 'error' : 'running',
    input: call.rawInput, output,
  };
  if (['shell', 'powershell', 'bash'].includes(tool)) {
    const code = toolExitCode({ state: raw });
    if (code !== undefined) state.exitCode = code;
    // A model-facing output trailer can indicate a failure. Only structured
    // execution metadata can establish a successful command.
    const marker = output?.match(/(?:^|\n)\[exit code: (-?\d+|null)\]\s*$/)?.[1];
    if (code === undefined && marker && marker !== '0') {
      state.status = 'error';
      if (Number.isSafeInteger(Number(marker))) state.exitCode = Number(marker);
    }
  }
  return { tool, callID: call.toolCallId, state };
}

// A single ACP turn may contain drafts, interleaved tools, thoughts and
// multiple text deltas. Only the last top-level reply is a delivery receipt.
export function acpEvents(sessionId, observe) {
  const calls = new Map();
  let messageId;
  let text = '';
  let tooLong = false;
  let started = false;
  let usedTool = false;

  function clear() {
    text = '';
    tooLong = false;
    messageId = undefined;
  }

  function update(params) {
    if (params.sessionId !== sessionId) return;
    const item = params.update;
    const kind = item.sessionUpdate;
    if (!['agent_thought_chunk', 'agent_message_chunk', 'tool_call', 'tool_call_update'].includes(kind)) return;
    const nested = item._meta?.claudeCode?.parentToolUseId || item._meta?.parentToolCallId;
    if (nested && kind.endsWith('_chunk')) return;
    if (kind === 'tool_call_update' && !calls.has(item.toolCallId)) return;
    if (!started || (usedTool && kind === 'agent_thought_chunk')) {
      if (started) observe({ type: 'step_finish' });
      observe({ type: 'step_start' });
      started = true;
      usedTool = false;
    }
    if (kind === 'agent_thought_chunk') {
      clear();
      observe({ type: 'reasoning' });
    } else if (kind === 'agent_message_chunk') {
      if (item.messageId != null && item.messageId !== messageId) clear();
      messageId = item.messageId ?? messageId;
      if (item.content.type !== 'text') return;
      if (text.length + item.content.text.length > 32_768) tooLong = true;
      if (!tooLong) text += item.content.text;
      observe({ type: 'text' });
    } else {
      if (kind === 'tool_call' && !nested) {
        clear();
        usedTool = true;
      }
      const previous = calls.get(item.toolCallId);
      const call = { ...previous };
      for (const [key, value] of Object.entries(item)) if (value != null) call[key] = value;
      const part = toolPart(call);
      if (part.state.status === 'running') calls.set(item.toolCallId, call);
      else calls.delete(item.toolCallId);
      observe({ type: 'tool_use', part });
    }
  }
  // Harness sends the tool_call first, then requests permission using
  // only its ID. Reuse only a live call from this exact ACP session.
  function permissionCall(request) {
    const current = { ...calls.get(request.toolCallId) };
    for (const [key, value] of Object.entries(request)) if (value != null) current[key] = value;
    return current;
  }
  return { update, permissionCall, report: () => ({ text, tooLong }) };
}
