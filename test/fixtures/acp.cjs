// An independent JSON-RPC peer. The process boundary tests the actual SDK,
// including framing, notification routing, stop reasons and cancellation.
const fs = require('node:fs');
const readline = require('node:readline');

module.exports = function serve({ sessionId = 'session-local-test', setup, prompt, onCancel, choices }) {
  const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
  const controls = { mode: 'default', model: 'default', effort: 'default', reasoning_effort: 'high' };
  const configOptions = () => Object.entries(controls).map(([id, currentValue]) => ({
    id, name: id, type: 'select', currentValue, options: choices?.(id, controls) ?? [{ value: currentValue, name: currentValue }],
  }));
  let pending;
  let created;
  let initialized = false;
  let serial = 0;
  const update = (update, id = sessionId) => send({ method: 'session/update', params: { sessionId: id, update } });
  const text = (text, messageId = 'final') => update({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } });
  const thought = () => update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'PRIVATE_REASONING' } });
  const tool = (title, status, rawInput, rawOutput, toolCallId = 'tool-' + ++serial) =>
    update({ sessionUpdate: 'tool_call', title, toolCallId, status, rawInput, rawOutput });
  const result = (toolCallId, status, rawOutput) =>
    update({ sessionUpdate: 'tool_call_update', toolCallId, status, rawOutput });
  const input = readline.createInterface({ input: process.stdin });
  const finish = (stopReason = 'end_turn') => {
    if (pending != null) send({ id: pending, result: { stopReason } });
    pending = undefined;
  };
  const fail = (message, data) => {
    send({ id: pending, error: { code: -32603, message, data } });
    pending = undefined;
  };
  input.on('line', async line => {
    const { method, params, id, result: response } = JSON.parse(line);
    if (id === 'permission' && !method) {
      if (response?.outcome?.outcome !== 'cancelled') process.exit(19);
      text('[CHECK] ACP 返回 cancelled\n[SUCCESS] 权限已拒绝');
      finish();
      return;
    }
    if (process.env.ACP_TRACE) fs.appendFileSync(process.env.ACP_TRACE, method + '\n');
    if (method === 'initialize' && !initialized && params.protocolVersion === 1) {
      initialized = true;
      send({ id, result: { protocolVersion: +(process.env.ACP_VERSION || 1),
        agentCapabilities: { sessionCapabilities: { close: {} } }, authMethods: [] } });
    } else if (method === 'session/new' && initialized && !created) {
      if (process.env.ACP_STALL === 'setup') return;
      created = params;
      await setup?.(created);
      send({ id, result: { sessionId, configOptions: configOptions() } });
    } else if (params?.sessionId !== sessionId || !created) {
      process.exit(16);
    } else if (method === 'session/set_config_option') {
      if (!process.env.ACP_REJECT_OPTION) controls[params.configId] = params.value;
      send({ id, result: { configOptions: configOptions() } });
    } else if (method === 'session/prompt' && pending == null) {
      pending = id;
      if (params.prompt.length !== 1 || params.prompt[0].type !== 'text') process.exit(17);
      if (process.env.ACP_PERMISSION) {
        send({ id: 'permission', method: 'session/request_permission', params: { sessionId,
          toolCall: { toolCallId: 'unsafe', title: 'shell', kind: 'execute' },
          options: [{ optionId: 'grant', kind: 'allow_always', name: 'Always allow' }] } });
        return;
      }
      if (process.env.ACP_STOP_REASON) {
        text('[SUCCESS] premature');
        finish(process.env.ACP_STOP_REASON);
        return;
      }
      const reason = await prompt({ prompt: params.prompt[0].text, created, controls, text, thought, tool, result, update, fail });
      if (reason !== 'wait') finish(reason);
    } else if (method === 'session/cancel') {
      if (process.env.ACP_STALL === 'cancel') {
        setInterval(() => {}, 10_000);
        return;
      }
      onCancel?.();
      finish('cancelled');
    } else if (method === 'session/close') {
      send({ id, result: {} });
      input.close();
      process.stdin.pause();
    } else process.exit(18);
  });
};
