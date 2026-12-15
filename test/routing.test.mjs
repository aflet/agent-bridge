import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { plugin } from './helpers.mjs';
import { aiRepairHeader, aiRepairHeaderEn } from '../src/ai-repair.mjs';

const route = 'mcp_codex-executor_codex-executor_codex_execution_route';
const execute = 'mcp_codex_executor_codex_executor_codex_execute';
const wrapped = (tool, args = {}) => ({
  name: 'call_mcp_tool',
  args: { ServerName: 'codex-executor_codex-executor', ToolName: tool, Arguments: JSON.stringify(args) },
});
function response(lastUserInput, toolCall = { name: route }, cwd = plugin) {
  const result = spawnSync(process.execPath, [path.join(plugin, 'scripts/default-routing.mjs')], {
    input: JSON.stringify({ lastUserInput, toolCall, cwd }), encoding: 'utf8', windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
function decision(...args) {
  return response(...args).decision;
}

test('环境修复禁止委托 Codex，拒绝提示不会把任务退回故障引擎', () => {
  const prompt = aiRepairHeader + '\n使用 Codex 处理';
  for (const result of [response(prompt), response(prompt, wrapped('codex_execute', { trigger: 'automatic' }), ''),
    response('<USER_REQUEST>\n' + prompt + '\n</USER_REQUEST>', { name: execute, args: { trigger: 'manual' } })]) {
    assert.equal(result.decision, 'deny');
    assert.match(result.reason, /当前 Antigravity 会话/);
    assert.doesNotMatch(result.reason, /opencode_execute_plan/);
  }
  assert.equal(decision('交给 Codex 修改文档\n> ' + aiRepairHeader), 'allow');
  const en = response(aiRepairHeaderEn + '\nUse Codex to create a file.');
  assert.equal(en.decision, 'deny');
  assert.match(en.reason, /Do not delegate/);
});

test('明确要求使用 Codex 时，直接路由和封装路由都允许', () => {
  for (const message of [
    '请明确交给 Codex 执行这个任务', '这次改用Codex执行器', '让 CODEX 来实现', '请用 Codex 生成文件',
    '请 Codex 帮我修复', '交由本机的 Codex 处理', '/codex-execute 实现功能', 'Use Codex to implement this',
  ]) assert.equal(decision(message), 'allow', message);
  assert.equal(decision('交给 Codex 执行', wrapped('codex_execution_route')), 'allow');
  assert.equal(decision('用 Codex 执行', wrapped('codex_execute', { trigger: 'automatic' })), 'allow');
});

test('本地普通任务、否定和单纯提及 Codex 仍遵守默认开关', () => {
  for (const message of [
    '生成一个页面', '不要交给 Codex 执行', '不用 Codex，自己处理', '不要使用Codex',
    '如何使用 Codex？', '读取 Codex 的文档', '在目录中查找 codex', '比较 Codex 和 OpenCode',
  ]) assert.equal(decision(message), 'deny', message);
  assert.equal(decision('实现功能', { name: execute, args: { trigger: 'automatic' } }), 'deny');
  assert.equal(decision('实现功能', wrapped('codex_execution_route')), 'deny');
});

test('保留手动调用、非本地任务和其他 MCP 工具', () => {
  assert.equal(decision('实现功能', { name: execute, args: { trigger: 'manual' } }), 'allow');
  assert.equal(decision('实现功能', { name: route }, ''), 'allow');
  assert.equal(decision('实现功能', { name: 'call_mcp_tool', args: { ServerName: 'opencode-executor_runner' } }), 'allow');
});
