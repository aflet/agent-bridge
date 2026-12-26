import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { scenario, read, ticket, packaged, plugin } from './helpers.mjs';

const { version } = read(path.join(plugin, 'plugin.json'));

const windows = { skip: process.platform !== 'win32' && '需要 Windows PowerShell 和 taskkill' };

test('开关、模型、中文工作区、结果摘要和附件清理', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  const tools = (await a.client.listTools()).tools;
  assert.equal(tools.length, 28);
  for (const name of ['opencode_permission', 'opencode_permission_rules', 'opencode_execution_preview']) {
    assert.deepEqual(tools.find(tool => tool.name === name)?._meta.ui.visibility, ['app']);
  }
  assert.deepEqual(tools.find((tool) => tool.name === 'opencode_execution_choice')?._meta.ui.visibility, ['app']);
  assert.deepEqual(tools.find((tool) => tool.name === 'opencode_update')?._meta.ui.visibility, ['app']);
  assert.deepEqual(tools.find((tool) => tool.name === 'opencode_environment_repair')?._meta.ui.visibility, ['model']);
  assert.deepEqual(tools.find((tool) => tool.name === 'opencode_prepare_ai_repair')?._meta.ui.visibility, ['app']);
  const repairStatus = tools.find((tool) => tool.name === 'opencode_repair_status');
  assert.deepEqual(repairStatus?._meta.ui.visibility, ['app']);
  assert.equal(repairStatus.annotations.readOnlyHint, true);
  assert.deepEqual(repairStatus.inputSchema.required.sort(), ['panel', 'token']);
  const token = randomUUID();
  assert.equal((await a.call('repair_status', { panel: randomUUID(), token })).isError, true);
  assert.deepEqual(await a.call('repair_status', { panel: a.panel, token }), { content: [], structuredContent: { stage: 'idle' } });
  const openPanel = tools.find((tool) => tool.name === 'opencode_open_panel');
  assert.deepEqual(openPanel?._meta['com.google.antigravity/ui'].entrypoints.map((entry) => entry.type), ['aux_pane', 'global']);
  assert.deepEqual(openPanel?.inputSchema.required ?? [], []);
  assert.ok(openPanel?.inputSchema.properties.conversationId);
  assert.ok(openPanel?.inputSchema.properties.workspace);
  const presetTool = tools.find((tool) => tool.name === 'opencode_preset');
  assert.deepEqual(presetTool?._meta.ui.visibility, ['app']);
  assert.equal(presetTool?._meta.ui.resourceUri, 'ui://opencode-executor/status.html');
  const jobSessionConfig = tools.find((tool) => tool.name === 'opencode_job_session_config');
  assert.deepEqual(jobSessionConfig?._meta.ui.visibility, ['app']);
  assert.equal(jobSessionConfig?._meta.ui.resourceUri, 'ui://opencode-executor/status.html');
  const sessionConfig = tools.find((tool) => tool.name === 'opencode_session_config');
  assert.deepEqual(sessionConfig?._meta.ui.visibility, ['model']);
  assert.equal(sessionConfig?._meta.ui.resourceUri, 'ui://opencode-executor/status.html');
  assert.equal(sessionConfig?.annotations.readOnlyHint, true);
  assert.ok(sessionConfig?.inputSchema.properties.proposedPresetId);
  assert.ok(sessionConfig?.inputSchema.properties.proposedPresetName);
  for (const name of ['opencode_history', 'opencode_self_check', 'opencode_repair', 'opencode_log_policy', 'opencode_job_retry',
    'opencode_project', 'opencode_conversation', 'opencode_tasks', 'opencode_jobs_stop', 'opencode_delegate']) {
    assert.deepEqual(tools.find((tool) => tool.name === name)?._meta.ui.visibility, ['app']);
  }
  const planned = tools.find((tool) => tool.name === 'opencode_execute_plan');
  assert.deepEqual(planned?._meta.ui.visibility, ['model']);
  assert.ok(planned.outputSchema.properties.status);
  const watcher = tools.find((tool) => tool.name === 'opencode_await_result');
  assert.equal(watcher.annotations.readOnlyHint, true);
  assert.equal(watcher._meta?.ui?.resourceUri, undefined);
  const card = (await a.client.readResource({ uri: 'ui://opencode-executor/status.html' })).contents[0].text;
  assert.match(card, /id="refresh-run"/);
  if (packaged) assert.doesNotMatch(card, /EMBED_BUNDLE/);
  assert.equal(ticket(await a.delegate('关闭时不执行')), null);
  assert.equal(s.jobs().length, 0);
  const models = await a.call('list_models', { panel: a.panel });
  assert.deepEqual(models.structuredContent?.models, ['fake/a', 'fake/b']);
  await a.settings({ enabled: true, model: 'fake/a', outputDirectory: '文档 目录' });
  const id = ticket(await a.delegate('中文任务'));
  const state = await a.until(id, 'done');
  assert.equal(state.summary, '[SUCCESS] 中文结果');
  assert.equal(state.plan, '中文任务');
  assert.equal(read(s.file(id, 'task.json')).outputDirectory, path.join(s.workspace, '文档 目录'));
  const { args, model: actualModel } = read(path.join(s.workspace, 'calls.jsonl'));
  assert.deepEqual(args, ['acp']);
  assert.equal(actualModel, 'fake/a');
  assert.deepEqual(s.attachments(), []);
  assert.equal((await a.settings()).structuredContent.last.status, 'done');
  const id2 = ticket(await a.delegate('中文任务'));
  assert.notEqual(id2, id);
  await a.until(id2, 'done');
});

test('同一委托跨服务并发重试只启动一次，改变模型、目录或编号时各自独立', windows, async (t) => {
  const s = scenario(t);
  const [a, b] = await Promise.all([s.start(), s.start()]);
  await a.call('tasks', { panel: a.panel, limit: 4 });
  await a.settings({ enabled: true, model: 'fake/a', outputDirectory: 'one' });
  const plan = 'wait 生成文件';
  const [first, retry] = await Promise.all([a.delegate(plan, 'request-one'), b.delegate(plan, 'request-one')]);
  const original = ticket(first);
  assert.equal(ticket(retry), original);
  await a.until(original, 'running');
  assert.equal(s.jobs().length, 1);
  await a.settings({ model: 'fake/b' });
  const model = ticket(await a.delegate(plan, 'request-one'));
  await b.settings({ outputDirectory: 'two' });
  const [directory, separate] = (await Promise.all([
    a.delegate(plan, 'request-one'), b.delegate(plan, 'request-two'),
  ])).map(ticket);
  const ids = [original, model, directory, separate];
  assert.equal(new Set(ids).size, 4);
  assert.equal(read(s.file(model, 'task.json')).model, 'fake/b');
  assert.equal(read(s.file(directory, 'task.json')).outputDirectory, path.join(s.workspace, 'two'));
  await Promise.all(ids.slice(1).map((id) => a.until(id, 'queued')));
  assert.equal(fs.readFileSync(path.join(s.workspace, 'calls.jsonl'), 'utf8').trim().split('\n').length, 1);
  await b.stop(separate);
  await a.until(separate, 'stopped');
  assert.equal((await a.status(original)).status, 'running');
  assert.equal((await a.status(directory)).canStop, true);
  s.release();
  await Promise.all([original, model, directory].map((id) => b.until(id, 'done')));
  assert.equal(fs.readFileSync(path.join(s.workspace, 'calls.jsonl'), 'utf8').trim().split('\n').length, 3);
  assert.deepEqual(s.attachments(), []);
});

test('拒绝写入交接附件时 ACP 仍可直接传递计划', windows, async (t) => {
  const s = scenario(t, { failCopy: true });
  const a = await s.start();
  await a.settings({ enabled: true });
  const result = await a.delegate('只通过 ACP 交接');
  await a.until(ticket(result), 'done');
  assert.equal(read(path.join(s.workspace, 'calls.jsonl')).plan, '只通过 ACP 交接');
  assert.deepEqual(s.attachments(), []);
});

test('CLI 缺失时，ACP 的启动错误返回到原委托', windows, async (t) => {
  const s = scenario(t, { omitCLI: true });
  const a = await s.start();
  await a.settings({ enabled: true });
  const result = await a.delegate('缺少 CLI');
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /未找到 OpenCode CLI/);
  assert.deepEqual(s.attachments(), []);
});

test('最近记录丢失、JSON 损坏、结果损坏均不影响设置读写', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  const recent = path.join(s.data, 'recent.json');
  const id = randomUUID();
  fs.writeFileSync(recent, JSON.stringify({ ticket: id }));
  const missing = await a.status(id);
  assert.equal(missing.status, 'unknown');
  assert.equal(missing.retry, undefined);
  assert.deepEqual((await a.settings({ enabled: true })).structuredContent,
    { enabled: true, permissionMode: 'smart', language: 'zh-CN', engine: 'opencode', model: '', opencodeMaxOutputTokens: 128000,
      dshMaxOutputTokens: 128000, claudeModel: null, claudeMaxOutputTokens: 128000,
      outputDirectory: '', pluginVersion: version, last: null });
  fs.writeFileSync(recent, '{');
  assert.equal((await a.settings({ model: 'fake/b' })).structuredContent.model, 'fake/b');
  fs.mkdirSync(s.file(id, ''), { recursive: true });
  fs.writeFileSync(recent, JSON.stringify({ ticket: id }));
  fs.writeFileSync(s.file(id, 'task.json'), JSON.stringify({ workspace: s.workspace }));
  fs.writeFileSync(s.file(id, 'result.json'), '{');
  assert.deepEqual((await a.settings({ enabled: false, outputDirectory: '导出' })).structuredContent,
    { enabled: false, permissionMode: 'smart', language: 'zh-CN', engine: 'opencode', model: 'fake/b', opencodeMaxOutputTokens: 128000,
      dshMaxOutputTokens: 128000, claudeModel: null, claudeMaxOutputTokens: 128000,
      outputDirectory: '导出', pluginVersion: version, last: null });
  assert.equal(ticket(await a.delegate('已关闭')), null);
});

test('原 MCP 服务退出后，新服务可以查看、停止任务和接收最终结果', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  const [keep, cancel] = (await Promise.all([a.delegate('wait 保留'),
    a.call('delegate', { workspace: s.newWorkspace(), plan: 'wait 停止' })])).map(ticket);
  await Promise.all([keep, cancel].map((id) => a.until(id, 'running')));
  await a.close();
  const b = await s.start();
  assert.equal((await b.status(cancel)).canStop, true);
  await b.stop(cancel);
  await b.until(cancel, 'stopped');
  assert.equal((await b.status(keep)).status, 'running');
  await b.close();
  s.release();
  const c = await s.start();
  assert.equal((await c.until(keep, 'done')).summary, '[SUCCESS] 中文结果');
  assert.deepEqual(s.attachments(), []);
});

test('启动时恢复异常中断的旧记录，只清理未被改动的交接文件', windows, async (t) => {
  const s = scenario(t);
  function interrupted(edited) {
    const id = randomUUID();
    const attachment = path.join(s.workspace, '.opencode-handoff-' + id.replaceAll('-', '') + '.md');
    fs.mkdirSync(s.file(id, ''), { recursive: true });
    fs.writeFileSync(s.file(id, 'task.json'), JSON.stringify({ workspace: s.workspace, plan: '计划' }));
    fs.writeFileSync(s.file(id, 'plan.md'), '计划');
    fs.writeFileSync(attachment, edited ? '改动' : '计划');
    fs.writeFileSync(s.file(id, 'decision'), 'execute');
    fs.writeFileSync(s.file(id, 'progress.json'), JSON.stringify({ status: 'running', pid: 0 }));
    return { id, attachment };
  }
  const normal = interrupted(false);
  const edited = interrupted(true);
  const a = await s.start();
  for (let i = 0; i < 50 && !fs.existsSync(s.file(edited.id, 'result.json')); i++) await delay(100);
  assert.equal(read(s.file(normal.id, 'result.json')).status, 'unknown');
  assert.equal(read(s.file(edited.id, 'result.json')).status, 'unknown');
  assert.match((await a.status(normal.id)).problem, /中断/);
  assert.equal(fs.existsSync(normal.attachment), false);
  assert.equal(fs.readFileSync(edited.attachment, 'utf8'), '改动');
});

test('无事件退出及模型错误不会误报执行完成', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  const [quiet, error] = (await Promise.all([a.delegate('quiet'), a.delegate('error')])).map(ticket);
  assert.equal((await a.until(quiet)).status, 'unknown');
  assert.match((await a.until(error, 'failed')).problem, /OpenCode ACP 执行任务失败/);
  assert.deepEqual(s.attachments(), []);
});
