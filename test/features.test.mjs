import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { scenario, read, ticket } from './helpers.mjs';
import { modelCatalog } from '../src/diagnostics.mjs';

const windows = { skip: process.platform !== 'win32' && '需要 Windows PowerShell' };
const day = 86_400_000;

test('模型查询按目录合并并发调用，一分钟后过期，强制刷新、失败和空列表不会复用旧结果', async () => {
  let now = 0;
  let calls = 0;
  const models = modelCatalog(async (key) => {
    ++calls;
    if (calls === 5) throw new Error('CLI offline');
    if (calls === 7) return [];
    return [(key || 'global') + '/' + calls];
  }, () => now);
  const first = models();
  assert.equal(models(), first);
  assert.equal(models(undefined, true), first);
  assert.deepEqual(await first, ['global/1']);
  assert.deepEqual(await models('project'), ['project/2']);
  now = 59_999;
  assert.deepEqual(await models(), ['global/1']);
  assert.deepEqual(await models('project', true), ['project/3']);
  now++;
  assert.deepEqual(await models(), ['global/4']);
  await assert.rejects(models('project', true), /CLI offline/);
  assert.deepEqual(await models('project'), ['project/6']);
  assert.deepEqual(await models('other'), []);
  assert.deepEqual(await models('other'), ['other/8']);
  for (let i = 0; i < 16; i++) await models('other' + i);
  assert.deepEqual(await models(), ['global/25']);
});

test('MCP 模型列表手动刷新读取新配置，环境自检跳过缓存，项目不污染全局模型', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  const readModels = async (params) => (await panelCall(a, 'list_models', params)).models;
  const workspace = s.workspace;
  assert.deepEqual(await readModels({ workspace }), ['fake/a', 'fake/b']);
  fs.writeFileSync(path.join(workspace, 'project-models'), '');
  assert.deepEqual(await readModels({ workspace }), ['fake/a', 'fake/b']);
  const diagnosis = await panelCall(a, 'self_check', { workspace });
  assert.match(diagnosis.checks.find((check) => check.id === 'models').message, /1 个模型/);
  assert.deepEqual(await readModels({ workspace, refresh: true }), ['fake/project']);
  assert.deepEqual(await readModels({}), ['fake/a', 'fake/b']);
  assert.equal(s.jobs().length, 0);
});

test('执行等级按工作目录和模型别名读取，旧版 CLI 仍可选模型，自检识别缺失的等级', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  const workspace = s.workspace;
  const catalog = await panelCall(a, 'list_models', { workspace });
  assert.deepEqual(catalog, { models: ['fake/a', 'fake/b'], variants: { 'fake/a': ['low', 'high', 'custom'] },
    names: { 'fake/a': '示例模型 · a' } });
  await a.settings({ model: 'fake/a#high' });
  const check = async () => (await panelCall(a, 'self_check', { workspace })).checks.find((item) => item.id === 'models');
  const selected = await check();
  assert.equal(selected.status, 'ok');
  assert.match(selected.message, /示例模型 · a · fake\/a#high/);
  fs.writeFileSync(path.join(workspace, 'legacy-cli'), '');
  const legacy = await panelCall(a, 'list_models', { workspace, refresh: true });
  assert.deepEqual(legacy, { models: ['fake/a', 'fake/b'], variants: {}, names: {} });
  const warning = await check();
  assert.equal(warning.status, 'warning');
  assert.match(warning.message, /执行等级 high/);
  fs.unlinkSync(path.join(workspace, 'legacy-cli'));
  fs.writeFileSync(path.join(workspace, 'project-models'), '');
  const project = await panelCall(a, 'list_models', { workspace, refresh: true });
  assert.deepEqual(project.variants, { 'fake/project': ['max'] });
  assert.deepEqual(project.names, { 'fake/project': '示例模型 · project' });
  assert.deepEqual((await panelCall(a, 'list_models')).variants, catalog.variants);
  assert.equal(s.jobs().length, 0);
});

test('首次自检漏掉供应商时在同一目录复查，已加载则只读一次，不启动任务', windows, async t => {
  const s = scenario(t);
  const a = await s.start();
  for (const flag of ['named-models', 'cold-provider']) fs.writeFileSync(path.join(s.workspace, flag), '');
  await a.settings({ model: 'studio/auto/fast#max' });
  const check = async () => (await panelCall(a, 'self_check', { workspace: s.workspace })).checks.find(item => item.id === 'models');
  const restored = await check();
  assert.equal(restored.status, 'ok', restored.message);
  assert.equal(restored.rechecked, true);
  assert.match(restored.message, /studio\/auto\/fast#max/);
  const reads = () => fs.readFileSync(path.join(s.workspace, 'model-reads'), 'utf8');
  assert.equal(reads(), '11');
  assert.equal((await check()).rechecked, undefined);
  assert.equal(reads(), '111');
  assert.deepEqual(s.jobs(), []);
});

test('自检和模型列表共用 OpenCode 已初始化的目录，只认可当前供应商列出的 max', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  const workspace = s.workspace;
  fs.writeFileSync(path.join(workspace, 'named-models'), '');
  const check = async (model) => {
    await a.settings({ model });
    return (await panelCall(a, 'self_check', { workspace })).checks.find(item => item.id === 'models');
  };
  const supported = await check('studio/auto/fast#max');
  assert.equal(supported.status, 'ok', supported.message);
  assert.match(supported.message, /studio\/auto\/fast#max/);
  const catalog = await panelCall(a, 'list_models', { workspace, refresh: true });
  assert.deepEqual(catalog.variants['studio/auto/fast'], ['max']);
  const unsupported = await check('other/auto/fast#max');
  assert.equal(unsupported.status, 'warning');
  assert.equal(unsupported.rechecked, true);
  assert.match(unsupported.message, /未列出已选执行等级 max/);
  assert.equal(s.jobs().length, 0);
});

test('同名模型按供应商和完整别名分别匹配，名称中的换行不能增加条目，执行仍传原始 ID', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  const workspace = s.workspace;
  fs.writeFileSync(path.join(workspace, 'named-models'), '');
  const catalog = await panelCall(a, 'list_models', { workspace });
  assert.deepEqual(catalog.models, ['other/auto/fast', 'studio/alias', 'studio/auto/fast', 'studio/unnamed']);
  assert.deepEqual(catalog.names, {
    'studio/auto/fast': 'Flash ——分组 · 快速', 'other/auto/fast': 'Flash ——分组 · 快速',
    'studio/alias': 'Alias malicious/id <label>',
  });
  assert.deepEqual(catalog.variants['studio/auto/fast'], ['max']);
  assert.deepEqual(catalog.variants['other/auto/fast'], ['low']);
  assert.doesNotMatch(JSON.stringify(catalog), /PRIVATE_HEADER|underlying-name|not-in-cli/);
  const selection = 'studio/auto/fast#max';
  await a.settings({ enabled: true, model: selection });
  const result = await a.call('execute_plan', { workspace, requestId: randomUUID(),
    plan: { goal: '验证模型别名', steps: ['读取设置'] } });
  await a.until(ticket(result), 'done');
  const { args, model: actualModel } = read(path.join(workspace, 'calls.jsonl'));
  assert.deepEqual(args, ['acp']);
  assert.equal(actualModel, selection);
  assert.equal((await panelCall(a, 'history')).items[0].model, selection);
});

test('Orchestrator 交接传入项目执行等级，恢复继承后使用全局等级，模型默认不加后缀', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  const workspace = s.workspace;
  await a.settings({ enabled: true, model: 'fake/a#low' });
  await panelCall(a, 'project', { workspace, action: 'save',
    overrides: { model: 'fake/a#custom', outputDirectory: null, paused: false } });
  async function run() {
    const result = await a.call('execute_plan', { workspace, requestId: randomUUID(),
      plan: { goal: '检查设置', steps: ['读取配置'] } });
    assert.ok(!result.isError, result.content[0].text);
    const id = ticket(result);
    await a.until(id, 'done');
    return read(s.file(id, 'task.json')).model;
  }
  assert.equal(await run(), 'fake/a#custom');
  await panelCall(a, 'project', { workspace, action: 'reset' });
  assert.equal(await run(), 'fake/a#low');
  await a.settings({ model: 'fake/a' });
  assert.equal(await run(), 'fake/a');
  const calls = fs.readFileSync(path.join(workspace, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls.map(call => call.model), ['fake/a#custom', 'fake/a#low', 'fake/a']);
});
function put(file, data, time = Date.now()) {
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
  fs.utimesSync(file, new Date(time), new Date(time));
}
function seed(s, status, age, options = {}) {
  const id = randomUUID();
  const finishedAt = Date.now() - age * day;
  const createdAt = finishedAt - 12_000;
  fs.mkdirSync(s.file(id, ''), { recursive: true });
  put(s.file(id, 'task.json'), { workspace: s.workspace, ...(!options.legacy && { plan: '任务 ' + age, createdAt }) }, createdAt);
  put(s.file(id, 'plan.md'), '旧版方案 ' + age, createdAt);
  put(s.file(id, 'decision'), 'execute', createdAt);
  put(s.file(id, 'opencode.log'), '历史原始日志', finishedAt);
  if (status) put(s.file(id, 'result.json'), {
    status, summary: '摘要 ' + age, ...(!options.legacy && { finishedAt }),
  }, finishedAt);
  return id;
}
async function panelCall(a, name, args = {}) {
  const result = await a.call(name, { panel: a.panel, ...args });
  assert.ok(!result.isError, result.content[0].text);
  return result.structuredContent;
}

test('任务历史倒序分页，兼容旧方案与时间，并隔离损坏记录', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  assert.deepEqual((await panelCall(a, 'history')).items, []);
  const old = seed(s, 'failed', 20, { legacy: true });
  const ids = Array.from({ length: 9 }, (_, i) => seed(s, 'done', i + 1));
  const broken = seed(s, 'failed', 0);
  put(s.file(broken, 'task.json'), '{');
  const first = await panelCall(a, 'history');
  assert.equal(first.total, 10);
  assert.equal(first.unreadable, 1);
  assert.equal(first.pages, 2);
  assert.deepEqual(first.items.map((item) => item.ticket), ids.slice(0, 8));
  assert.equal(first.items[0].summary, '摘要 1');
  assert.equal(first.items[0].finishedAt - first.items[0].createdAt, 12_000);
  assert.equal(first.items[0].logAvailable, true);
  const second = await panelCall(a, 'history', { page: 99 });
  assert.equal(second.page, 2);
  assert.deepEqual(second.items.map((item) => item.ticket), [ids[8], old]);
  assert.equal(second.items[1].plan, '旧版方案 20');
  assert.equal(second.items[1].canRetry, true);
  assert.ok(second.items[1].finishedAt > second.items[1].createdAt);
});

test('执行失败后并发重试仅执行一次，保留完整方案、原模型、原目录和失败记录', windows, async (t) => {
  const s = scenario(t);
  const [a, b] = await Promise.all([s.start(), s.start()]);
  await a.settings({ enabled: true, model: 'fake/a#high', outputDirectory: '原产物' });
  const plan = 'fail-once\n' + '保留完整要求'.repeat(100);
  const failed = ticket(await a.delegate(plan));
  const initial = await a.until(failed, 'failed');
  assert.equal(initial.canRetry, true);
  assert.ok(initial.plan.length < plan.length);
  const original = read(s.file(failed, 'result.json'));
  await b.settings({ model: 'fake/b', outputDirectory: '新设置' });
  const retries = await Promise.all([a, b].map((client) => client.call('job_retry', { ticket: failed })));
  const id = retries[0].structuredContent?.ticket;
  assert.ok(id, JSON.stringify(retries));
  assert.notEqual(id, failed);
  assert.equal(retries[1].structuredContent.ticket, id);
  assert.equal((await b.until(id, 'done')).retryOf, failed);
  const copy = read(s.file(id, 'task.json'));
  assert.equal(copy.plan, plan);
  assert.equal(copy.model, 'fake/a#high');
  assert.equal(copy.workspace, s.workspace);
  assert.equal(copy.outputDirectory, path.join(s.workspace, '原产物'));
  assert.deepEqual(read(s.file(failed, 'result.json')), original);
  assert.equal((await a.status(failed)).retryTicket, id);
  assert.equal((await a.call('job_retry', { ticket: failed })).structuredContent.ticket, id);
  assert.equal((await panelCall(a, 'history')).items[0].ticket, id);
  assert.equal(s.jobs().length, 2);
  assert.equal(fs.readFileSync(path.join(s.workspace, 'calls.jsonl'), 'utf8').trim().split('\n').length, 2);
});

test('重试只适用于明确失败，开关关闭或旧方案缺失时不会误执行', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  const startup = seed(s, 'startup_failed', 1, { legacy: true });
  const disabled = await a.call('job_retry', { ticket: startup });
  assert.equal(disabled.isError, true);
  assert.match(disabled.content[0].text, /关闭/);
  await a.settings({ enabled: true });
  for (const status of ['done', 'stopped', 'unknown', 'running', 'starting', 'stopping']) {
    const id = seed(s, status, 1);
    assert.equal((await a.call('job_retry', { ticket: id })).isError, true);
  }
  const empty = seed(s, 'failed', 2, { legacy: true });
  put(s.file(empty, 'plan.md'), ' ');
  assert.equal((await a.call('job_retry', { ticket: empty })).isError, true);
  assert.equal(fs.existsSync(path.join(s.workspace, 'calls.jsonl')), false);
  const retry = (await a.call('job_retry', { ticket: startup })).structuredContent;
  assert.equal((await a.until(retry.ticket, 'done')).plan, '旧版方案 1');
});

test('环境自检报告版本和可用模型，选中模型未列出时告警，无模型任务及探测文件残留', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  const report = await panelCall(a, 'self_check');
  assert.equal(report.checks.length, 6);
  assert.ok(report.checks.every((item) => item.status === 'ok'), JSON.stringify(report));
  assert.match(report.checks.find((item) => item.id === 'cli').message, /2\.4\.5/);
  await a.settings({ model: 'fake/missing' });
  const next = await panelCall(a, 'self_check');
  assert.equal(next.checks.find((item) => item.id === 'models').status, 'warning');
  assert.equal(fs.readdirSync(s.data).some((name) => name.startsWith('.check-')), false);
  assert.equal(s.jobs().length, 0);
});

test('CLI 缺失时自检仍返回其他检查和修复提示', windows, async (t) => {
  const s = scenario(t, { omitCLI: true });
  const a = await s.start();
  const { checks } = await panelCall(a, 'self_check');
  assert.equal(checks.find((item) => item.id === 'cli').status, 'error');
  assert.match(checks.find((item) => item.id === 'cli').message, /PATH/);
  assert.equal(checks.find((item) => item.id === 'models').status, 'warning');
  assert.equal(checks.find((item) => item.id === 'data').status, 'ok');
});

test('启动清理仅处理已到期的终态日志，不删活跃任务、未知状态、近期日志或其他文件', windows, async (t) => {
  const s = scenario(t);
  const expired = ['done', 'failed', 'startup_failed', 'stopped'].map((state) => seed(s, state, 40, { legacy: true }));
  const recent = seed(s, 'done', 29);
  const unknown = seed(s, 'unknown', 60);
  const live = seed(s, null, 60);
  put(s.file(live, 'progress.json'), { pid: process.pid, status: 'running' });
  const modified = seed(s, 'done', 60);
  put(s.file(modified, 'opencode.log'), '最近写入');
  const bad = seed(s, 'failed', 40);
  put(s.file(bad, 'result.json'), '{', Date.now() - 40 * day);
  const badTask = seed(s, 'done', 40);
  put(s.file(badTask, 'task.json'), '{');
  const output = path.join(s.workspace, 'opencode.log');
  put(output, '用户文件', Date.now() - 100 * day);
  put(s.file(expired[0], 'another.log'), '其他文件', Date.now() - 60 * day);
  const a = await s.start();
  for (let i = 0; i < 100 && !fs.existsSync(path.join(s.data, 'last-cleanup.json')); i++) await delay(50);
  const policy = await panelCall(a, 'log_policy');
  assert.equal(policy.days, 30);
  assert.equal(policy.last.removed, 4);
  assert.equal(policy.last.errors, 2);
  for (const id of expired) {
    assert.ok(!fs.existsSync(s.file(id, 'opencode.log')));
    for (const name of ['result.json', 'plan.md', 'task.json']) assert.ok(fs.existsSync(s.file(id, name)));
  }
  for (const id of [live, unknown, recent, bad, badTask, modified]) assert.ok(fs.existsSync(s.file(id, 'opencode.log')));
  assert.equal(fs.readFileSync(output, 'utf8'), '用户文件');
  assert.equal(fs.readFileSync(s.file(expired[0], 'another.log'), 'utf8'), '其他文件');
});

test('日志保留策略跨重启生效，可关闭清理，异常配置和非法天数不触发删除', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await panelCall(a, 'log_policy', { days: 0 });
  const old = seed(s, 'done', 120);
  const medium = seed(s, 'failed', 10);
  await a.close();
  const b = await s.start();
  assert.equal((await panelCall(b, 'log_policy')).days, 0);
  assert.ok(fs.existsSync(s.file(old, 'opencode.log')));
  assert.equal((await b.call('log_policy', { panel: b.panel, days: -1 })).isError, true);
  assert.equal((await panelCall(b, 'log_policy', { days: 90 })).last.removed, 1);
  assert.ok(fs.existsSync(s.file(medium, 'opencode.log')));
  assert.equal((await panelCall(b, 'log_policy', { days: 7 })).last.removed, 1);
  assert.equal((await panelCall(b, 'log_policy', { days: 7 })).last.removed, 0);
  await b.close();
  const kept = seed(s, 'done', 120);
  put(path.join(s.data, 'log-policy.json'), '{');
  const c = await s.start();
  assert.equal((await c.call('log_policy', { panel: c.panel })).isError, true);
  assert.ok(fs.existsSync(s.file(kept, 'opencode.log')));
});

test('非当前设置面板不能查看历史、读取自检或调整日志策略', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  for (const name of ['history', 'self_check', 'log_policy']) {
    const result = await a.call(name, { panel: randomUUID(), ...(name === 'log_policy' && { days: 7 }) });
    assert.equal(result.isError, true);
  }
  assert.ok(!fs.existsSync(path.join(s.data, 'log-policy.json')));
});
