import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { setLanguage } from '../src/i18n.mjs';
import { describeHarness, dshPicker } from '../src/dsh-view.mjs';
import { dshModelPicker } from '../src/dsh-model-view.mjs';
import { labels, phase, metrics, updateEvents, formatDuration } from '../src/activity-view.mjs';
import { projectEditor } from '../src/project-view.mjs';
import { conversationEditor } from '../src/conversation-view.mjs';
import { taskCenter } from '../src/tasks-view.mjs';

// Only the dynamic views are exercised here. No CLI, browser or model is used.
function view(t) {
  const elements = new Map();
  class Element {
    dataset = {};
    items = [];
    value = '';
    listeners = {};
    setAttribute(key, value) { this[key] = value; }
    addEventListener(key, callback) { this.listeners[key] = callback; }
    replaceChildren(...items) { this.items = items; }
    append(...items) { this.items.push(...items); }
  }
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const previous = { document: globalThis.document, Option: globalThis.Option };
  globalThis.document = { getElementById: get, createElement: () => new Element(), addEventListener() {} };
  globalThis.Option = class {
    constructor(label, value) { this.textContent = label; this.value = value; }
  };
  t.after(() => {
    setLanguage('zh-CN');
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[name];
      else globalThis[name] = value;
    }
  });
  return get;
}

test('启动阶段支持中英文，失败只列已发生的耗时，旧记录无额外标签', t => {
  const list = view(t)('events');
  const startup = { stage: 'session', since: Date.now(), durations: { prepare: 97, initialize: 2380 } };
  const job = { status: 'starting', engine: 'claude', activity: { startup } };
  assert.match(phase(job), /^创建会话 · \d+ 秒/);
  updateEvents(list, job);
  const stages = () => list.items[0].items.map(row => row.textContent);
  assert.deepEqual(stages(), ['准备 97 毫秒', 'ACP 初始化 2.38 秒']);
  setLanguage('en');
  assert.match(phase(job), /^Creating session · /);
  job.status = 'startup_failed';
  delete startup.since;
  startup.totalMs = 2577;
  startup.durations.session = 100;
  updateEvents(list, job);
  assert.deepEqual(stages(), ['Setup 97ms', 'ACP init 2.38s', 'Session 100ms (interrupted)']);
  assert.equal(metrics(job), 'Startup 2.58s');
  assert.equal(phase({ ...job, status: 'stopped', cancelledBeforeStart: true }), 'Startup cancelled');
  updateEvents(list, { status: 'done', activity: { events: [] } });
  assert.equal(list.items.length, 0);
});

test('切换语言刷新同一组活动和耗时，仅翻译执行器生成的标签', (t) => {
  const list = view(t)('events');
  const activity = { steps: 1, tools: 2, startedAt: 1000, current: '等待 DeepSeek Harness 响应',
    events: ['开始第 1 步', '运行命令失败', '项目自定义标签'].map((label) => ({ at: 1000, label })) };
  const done = { status: 'done', activity, finishedAt: 62100 };
  updateEvents(list, done);
  assert.equal(list.items[0].items[1], '开始第 1 步');
  setLanguage('en');
  updateEvents(list, done);
  assert.deepEqual(list.items.map(row => row.items[1]), ['Step 1 started', 'Command failed', '项目自定义标签']);
  assert.equal(phase({ status: 'running', activity: { ...activity, startedAt: Date.now() } }), 'Waiting for DeepSeek Harness');
  assert.equal(metrics(done), 'Elapsed 1m 1s · 1 step · 2 tool calls');
  assert.equal(formatDuration(3_726_000), '1h 2m');
  assert.equal(labels.done, 'Completed');
  assert.equal(describeHarness({ dshEffort: 'max', dshTeam: false }), 'Harness default model · Reasoning Max · Team Off');
  assert.equal(describeHarness({ dshModel: 'demo/route/flash', dshTeam: true }), 'demo/route/flash · Team On');
  setLanguage('zh-CN');
  assert.equal(labels.done, '执行完成');
  assert.match(metrics(done), /1 分 1 秒/);
});

const feedback = (el, text) => { el.textContent = text; };
const workspace = 'D:\\开发\\示例';

test('团队开关显示 Harness 原生默认值，刷新不覆盖显式关闭，也不主动保存', async t => {
  const get = view(t);
  const picker = dshPicker('execution', async () => assert.fail('unexpected save'),
    async () => ({ models: [], defaultTeam: true }));
  picker.render({ dshTeam: null });
  await picker.load('panel');
  const toggle = get('execution-dsh-team');
  assert.equal(toggle.checked, true);
  assert.equal(picker.value().dshTeam, null);
  picker.render({ dshTeam: false });
  await picker.load('panel', undefined, true);
  assert.equal(toggle.checked, false);
  assert.equal(picker.value().dshTeam, false);
});

test('Harness 空列表可保留默认选择，非法默认值不显示，恢复后展示完整无别名 ID', async (t) => {
  const get = view(t);
  const answers = [
    { models: [], defaultModel: '' },
    { models: ['demo/b'], defaultModel: { id: 'invalid' } },
    { models: ['demo/route/flash'], defaultModel: 'demo/route/flash' },
  ];
  const picker = dshModelPicker('execution', async () => answers.shift(), () => assert.fail('unexpected save'));
  const model = get('execution-dsh-model');
  const info = get('execution-dsh-model-info');
  const note = get('execution-dsh-feedback');
  picker.setDisabled(false);
  await picker.load('panel');
  assert.equal(picker.value(), null);
  assert.equal(model.items.length, 1);
  assert.equal(info.hidden, true);
  assert.match(note.textContent, /暂未列出/);
  setLanguage('en');
  picker.relocalize();
  assert.match(note.textContent, /no available models/);
  assert.equal(model.title, 'Harness default');
  await get('execution-dsh-refresh').listeners.click();
  assert.equal(note.dataset.level, 'error');
  assert.equal(model.items.length, 1);
  await get('execution-dsh-refresh').listeners.click();
  assert.equal(note.hidden, true);
  assert.equal(info.hidden, false);
  assert.equal(model.title, 'Harness default · demo/route/flash');
  assert.equal(model.value, '');
  picker.render('demo/route/flash');
  assert.equal(info.items.length, 1);
  assert.equal(info.items[0].items[0].textContent, 'demo');
  assert.equal(info.items[0].items[1], '/route/flash');
});

test('项目草稿的目录、命令、模型、推理等级、团队开关在切换语言时保留，且不重新请求', async (t) => {
  const get = view(t);
  const calls = [];
  const editor = projectEditor(async (name, args) => {
    calls.push(name);
    if (name === 'opencode_list_models' && args.engine === 'dsh') return {
      models: ['demo/route/flash'], names: { 'demo/route/flash': '中文名称' }, defaultModel: 'demo/route/flash',
    };
    if (name === 'opencode_list_models') return { models: ['demo/a'], names: { 'demo/a': '中文模型' }, variants: { 'demo/a': ['max'] } };
    if (args.action === 'list') return { projects: [{ workspace, saved: true }] };
    assert.equal(args.action, 'read');
    return { workspace, overrides: { model: null, paused: false, outputDirectory: '原始目录' },
      global: { engine: 'opencode', model: '', dshEffort: 'low', dshTeam: true }, effective: { enabled: true } };
  }, feedback, () => {});
  editor.reset('panel');
  await get('scope-project').listeners.click();
  get('project-path').value = workspace;
  await get('project-load').listeners.click();
  get('project-output').value = '输出草稿';
  get('project-verifier').value = 'node 检查.js';
  get('project-model').value = 'demo/a';
  get('project-model').listeners.change();
  get('project-variant').value = 'max';
  get('project-engine').value = 'dsh';
  get('project-engine').listeners.change();
  await flush();
  get('project-dsh-model').value = 'demo/route/flash';
  get('project-dsh-model').listeners.change();
  get('project-dsh-effort').value = 'high';
  get('project-dsh-team').checked = false;
  get('project-dsh-team').listeners.change();
  const count = calls.length;
  for (const language of ['en', 'zh-CN']) {
    setLanguage(language);
    editor.relocalize();
    assert.equal(get('project-output').value, '输出草稿');
    assert.equal(get('project-verifier').value, 'node 检查.js');
    assert.equal(get('project-model').value, 'demo/a');
    assert.equal(get('project-variant').value, 'max');
    assert.equal(get('project-name').textContent, '中文模型');
    assert.equal(get('project-engine').value, 'dsh');
    assert.equal(get('project-engine-tip-title').textContent, language === 'en' ? 'Split up the work' : '分工协作');
    assert.match(get('project-engine-tip-body').textContent, language === 'en' ? /Agent teams/ : /智能体团队协作/);
    assert.equal(get('project-dsh-model').value, 'demo/route/flash');
    assert.equal(get('project-dsh-model').title, '中文名称 · demo/route/flash');
    assert.equal(get('project-dsh-model').items[0].textContent,
      (language === 'en' ? 'Inherit global model' : '继承全局模型') + ' · 中文名称 · demo/route/flash');
    assert.equal(get('project-dsh-team').checked, false);
    assert.equal(get('project-dsh-effort').value, 'high');
    assert.equal(get('project-list').items[1].textContent, (language === 'en' ? 'Configured · ' : '已配置 · ') + workspace);
    assert.match(get('project-effective').textContent, language === 'en' ? /Unsaved.*High.*Team Off/ : /待保存.*High.*团队 关闭/);
  }
  assert.equal(calls.length, count);
});

test('会话草稿的引擎、模型、推理等级、团队开关和输出上限在切换语言时保留，且不重新请求', async (t) => {
  const get = view(t);
  const calls = [];
  const conversationId = '12345678-1234-4123-8123-123456789abc';
  const inherited = {
    enabled: true, engine: 'opencode', model: '', dshModel: null, dshEffort: 'low', dshTeam: true,
    claudeModel: null, claudeEffort: null, opencodeMaxOutputTokens: 128000, dshMaxOutputTokens: 64000,
    claudeMaxOutputTokens: 128000, outputDirectory: 'opencode-output',
  };
  const overrides = {
    engine: null, model: null, dshModel: null, dshEffort: null, dshTeam: null, claudeModel: null, claudeEffort: null,
    opencodeMaxOutputTokens: null, dshMaxOutputTokens: null, claudeMaxOutputTokens: null,
  };
  const state = {
    conversationId, workspace, title: '示例会话', updatedAt: 1, saved: true, inherited, overrides,
    effective: { enabled: true, engine: 'opencode' },
  };
  const editor = conversationEditor(async (name, args) => {
    calls.push(name + ':' + (args.action ?? args.engine ?? ''));
    if (name === 'opencode_list_models' && args.engine === 'dsh') return {
      models: ['demo/route/flash'], names: { 'demo/route/flash': '中文名称' }, defaultModel: 'demo/route/flash',
    };
    if (name === 'opencode_list_models') return { models: ['demo/a'], names: { 'demo/a': '中文模型' }, variants: { 'demo/a': ['max'] } };
    if (name === 'opencode_conversation' && args.action === 'list') return {
      conversations: [{ conversationId, workspace, title: '示例会话', updatedAt: 1, saved: true }],
    };
    assert.equal(name, 'opencode_conversation');
    assert.equal(args.action, 'read');
    assert.equal(args.conversationId, conversationId);
    return state;
  }, feedback, () => {});
  editor.reset('panel');
  await get('scope-conversation').listeners.click();
  get('conversation-id').value = conversationId;
  await get('conversation-load').listeners.click();
  await flush();
  get('conversation-model').value = 'demo/a';
  get('conversation-model').listeners.change();
  get('conversation-variant').value = 'max';
  get('conversation-variant').listeners.change();
  get('conversation-engine').value = 'dsh';
  get('conversation-engine').listeners.change();
  await flush();
  get('conversation-dsh-model').value = 'demo/route/flash';
  get('conversation-dsh-model').listeners.change();
  get('conversation-dsh-effort').value = 'high';
  get('conversation-dsh-effort').listeners.change();
  get('conversation-dsh-team').checked = false;
  get('conversation-dsh-team').listeners.change();
  get('conversation-output-tokens').value = '32000';
  get('conversation-output-tokens').listeners.input();
  const count = calls.length;
  for (const language of ['en', 'zh-CN']) {
    setLanguage(language);
    editor.relocalize();
    assert.equal(get('conversation-output-tokens').value, '32000');
    assert.equal(get('conversation-model').value, 'demo/a');
    assert.equal(get('conversation-variant').value, 'max');
    assert.equal(get('conversation-name').textContent, '中文模型');
    assert.equal(get('conversation-engine').value, 'dsh');
    assert.equal(get('conversation-engine-inherit').textContent,
      (language === 'en' ? 'Inherit · ' : '继承上级 · ') + 'OpenCode');
    assert.equal(get('conversation-engine-tip-title').textContent, language === 'en' ? 'Split up the work' : '分工协作');
    assert.match(get('conversation-engine-tip-body').textContent, language === 'en' ? /Agent teams/ : /智能体团队协作/);
    assert.equal(get('conversation-dsh-model').value, 'demo/route/flash');
    assert.equal(get('conversation-dsh-model').title, '中文名称 · demo/route/flash');
    assert.equal(get('conversation-dsh-model').items[0].textContent,
      (language === 'en' ? 'Inherit from project or global' : '继承上级模型') + ' · 中文名称 · demo/route/flash');
    assert.equal(get('conversation-dsh-team').checked, false);
    assert.equal(get('conversation-dsh-effort').value, 'high');
    assert.match(get('conversation-effective').textContent, language === 'en' ? /Unsaved.*High.*Team Off/ : /待保存.*High.*团队 关闭/);
    assert.match(get('conversation-workspace').textContent, language === 'en' ? /^Workspace: / : /^关联工作区：/);
    assert.ok(get('conversation-list').items[1].textContent.startsWith(
      (language === 'en' ? 'Configured · ' : '已配置 · ') + '示例会话'));
  }
  assert.equal(calls.length, count);
});

test('任务列表切换语言保留筛选、展开、批量确认状态和原始任务标题', async (t) => {
  const get = view(t);
  const item = { plan: '写入文件', ticket: 'abc', workspace, status: 'queued', canStop: true, position: 2 };
  let reads = 0;
  const tasks = taskCenter(async () => {
    reads++;
    return { items: [item, { ...item, ticket: 'def', workspace: 'D:\\other' }], limit: 3 };
  }, labels, feedback, () => '自定义模型');
  t.after(() => tasks());
  tasks('panel');
  await flush();
  get('task-filter').value = workspace;
  get('task-filter').listeners.change();
  const [row] = get('task-list').items;
  const [box, details] = row.items;
  details.open = true;
  box.checked = true;
  box.listeners.change();
  get('task-stop').listeners.click();
  setLanguage('en');
  tasks.relocalize();
  assert.equal(get('task-filter').value, workspace);
  assert.equal(get('task-list').items.length, 1);
  assert.equal(get('task-list').items[0], row);
  assert.ok(box.checked && details.open);
  assert.equal(box['aria-label'], 'Select task 写入文件');
  assert.equal(get('task-stop').textContent, 'Confirm stop (1)');
  assert.equal(details.items[1].items[2].textContent, 'Model · 自定义模型');
  assert.equal(reads, 1);
});
