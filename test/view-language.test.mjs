import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { setLanguage } from '../src/i18n.mjs';
import { describeHarness, dshPicker } from '../src/dsh-view.mjs';
import { dshModelPicker } from '../src/dsh-model-view.mjs';
import { labels, phase, metrics, updateEvents, formatDuration } from '../src/activity-view.mjs';
import { projectEditor } from '../src/project-view.mjs';
import { conversationEditor } from '../src/conversation-view.mjs';
import { sessionConfigView } from '../src/session-card.mjs';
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

test('会话配置自动保存后切换语言保留当前状态，且切语言不重新请求', async (t) => {
  const get = view(t);
  const calls = [];
  const conversationId = '12345678-1234-4123-8123-123456789abc';
  const keys = ['engine', 'model', 'dshModel', 'dshEffort', 'dshTeam', 'claudeModel', 'claudeEffort',
    'paused', 'outputDirectory', 'opencodeMaxOutputTokens', 'dshMaxOutputTokens', 'claudeMaxOutputTokens'];
  const inherited = {
    enabled: true, engine: 'opencode', model: '', dshModel: null, dshEffort: 'low', dshTeam: true,
    claudeModel: null, claudeEffort: null, opencodeMaxOutputTokens: 128000, dshMaxOutputTokens: 64000,
    claudeMaxOutputTokens: 128000, outputDirectory: 'opencode-output',
  };
  let savedOverrides = Object.fromEntries(keys.map((key) => [key, null]));
  let alias = '';
  function summary(engine) {
    const pick = (key) => savedOverrides[key] ?? null;
    const modelKey = engine === 'dsh' ? 'dshModel' : engine === 'claude' ? 'claudeModel' : 'model';
    return { engine: pick('engine'), model: pick(modelKey), paused: savedOverrides.paused === true,
      outputDirectory: pick('outputDirectory') };
  }
  function state() {
    const engine = savedOverrides.engine || inherited.engine;
    const effective = {
      enabled: savedOverrides.paused !== true, engine,
      model: engine === 'opencode' ? (savedOverrides.model ?? inherited.model) : '',
      maxOutputTokens: 128000, outputDirectory: savedOverrides.outputDirectory ?? inherited.outputDirectory,
    };
    if (engine === 'dsh') {
      if (savedOverrides.dshModel !== '' && (savedOverrides.dshModel ?? inherited.dshModel) != null) {
        effective.dshModel = savedOverrides.dshModel ?? inherited.dshModel;
      }
      if (savedOverrides.dshEffort !== 'default' && (savedOverrides.dshEffort ?? inherited.dshEffort) != null) {
        effective.dshEffort = savedOverrides.dshEffort ?? inherited.dshEffort;
      }
      if ((savedOverrides.dshTeam ?? inherited.dshTeam) != null) effective.dshTeam = savedOverrides.dshTeam ?? inherited.dshTeam;
    }
    return {
      conversationId, workspace, title: '示例会话', updatedAt: 1,
      saved: keys.some((key) => savedOverrides[key] !== null), alias, inherited,
      overrides: { ...savedOverrides }, hiddenOverrides: [], overridesSummary: summary(engine), effective,
    };
  }
  const editor = conversationEditor(async (name, args) => {
    calls.push(name + ':' + (args.action ?? args.engine ?? ''));
    if (name === 'opencode_list_models' && args.engine === 'dsh') return {
      models: ['demo/route/flash'], names: { 'demo/route/flash': '中文名称' }, defaultModel: 'demo/route/flash',
    };
    if (name === 'opencode_list_models') return { models: ['demo/a'], names: { 'demo/a': '中文模型' }, variants: { 'demo/a': ['max'] } };
    if (name === 'opencode_conversation' && args.action === 'list') return {
      conversations: [{ conversationId, workspace, title: '示例会话', alias, updatedAt: 1,
        saved: keys.some((key) => savedOverrides[key] !== null), hiddenOverrides: [],
        overridesSummary: summary(savedOverrides.engine || inherited.engine) }],
    };
    assert.equal(name, 'opencode_conversation');
    if (args.action === 'reset') {
      savedOverrides = Object.fromEntries(keys.map((key) => [key, null]));
      return state();
    }
    if (args.action === 'save') {
      if (args.overrides) {
        for (const key of keys) {
          if (Object.hasOwn(args.overrides, key)) savedOverrides[key] = args.overrides[key] ?? null;
        }
        savedOverrides.paused = savedOverrides.paused === true ? true : null;
      }
      if (args.alias !== undefined) alias = args.alias ?? '';
      return state();
    }
    assert.equal(args.action, 'read');
    assert.equal(args.conversationId, conversationId);
    return state();
  }, feedback, () => {});
  editor.reset('panel');
  await get('scope-conversation').listeners.click();
  await flush();
  get('conversation-id').value = conversationId;
  await get('conversation-load').listeners.click();
  await flush();
  get('conversation-model').value = 'demo/a';
  get('conversation-model').listeners.change();
  await flush();
  get('conversation-variant').value = 'max';
  get('conversation-variant').listeners.change();
  await flush();
  get('conversation-engine').value = 'dsh';
  get('conversation-engine').listeners.change();
  await flush();
  get('conversation-dsh-model').value = 'demo/route/flash';
  get('conversation-dsh-model').listeners.change();
  await flush();
  get('conversation-dsh-effort').value = 'high';
  get('conversation-dsh-effort').listeners.change();
  await flush();
  get('conversation-dsh-team').checked = false;
  get('conversation-dsh-team').listeners.change();
  await flush();
  get('conversation-output-tokens').value = '32000';
  get('conversation-output-tokens').listeners.input();
  get('conversation-output-tokens').listeners.blur();
  await flush();
  get('conversation-output-inherit').checked = false;
  get('conversation-output-inherit').listeners.change();
  await flush();
  get('conversation-output').value = '会话产物';
  get('conversation-output').listeners.blur();
  await flush();
  get('conversation-alias').value = '示例别名';
  get('conversation-alias').listeners.blur();
  await flush();
  assert.equal(savedOverrides.engine, 'dsh');
  assert.equal(savedOverrides.model, 'demo/a#max');
  assert.equal(savedOverrides.dshModel, 'demo/route/flash');
  assert.equal(savedOverrides.dshEffort, 'high');
  assert.equal(savedOverrides.dshTeam, false);
  assert.equal(savedOverrides.dshMaxOutputTokens, 32000);
  assert.equal(savedOverrides.outputDirectory, '会话产物');
  assert.equal(alias, '示例别名');
  const textOf = (element) => [element.textContent, ...(element.items ?? []).map(textOf)].join(' ');
  const count = calls.length;
  for (const language of ['en', 'zh-CN']) {
    setLanguage(language);
    editor.relocalize();
    assert.equal(get('conversation-output-tokens').value, '32000');
    assert.equal(get('conversation-output').value, '会话产物');
    assert.equal(get('conversation-output-inherit').checked, false);
    assert.equal(get('conversation-alias').value, '示例别名');
    assert.equal(get('conversation-model').value, 'demo/a');
    assert.equal(get('conversation-variant').value, 'max');
    assert.equal(get('conversation-name').textContent, '中文模型');
    assert.equal(get('conversation-engine').value, 'dsh');
    assert.equal(get('conversation-engine-inherit').textContent,
      (language === 'en' ? 'Inherit · ' : '改为继承上级 · ') + 'OpenCode');
    assert.equal(get('conversation-engine-tip-title').textContent, language === 'en' ? 'Split up the work' : '分工协作');
    assert.match(get('conversation-engine-tip-body').textContent, language === 'en' ? /Agent teams/ : /智能体团队协作/);
    assert.equal(get('conversation-dsh-model').value, 'demo/route/flash');
    assert.equal(get('conversation-dsh-model').title, '中文名称 · demo/route/flash');
    assert.equal(get('conversation-dsh-model').items[0].textContent,
      (language === 'en' ? 'Inherit from project or global' : '继承上级模型') + ' · 中文名称 · demo/route/flash');
    assert.equal(get('conversation-dsh-team').checked, false);
    assert.equal(get('conversation-dsh-effort').value, 'high');
    assert.match(get('conversation-effective').textContent,
      language === 'en' ? /Active.*High.*Team Off/ : /当前生效.*高（High）.*团队 关闭/);
    assert.match(get('conversation-workspace').textContent, language === 'en' ? /^Workspace: / : /^关联工作区：/);
    const listText = textOf(get('conversation-list'));
    assert.match(listText, language === 'en' ? /示例别名.*Configured/ : /示例别名.*已配置/);
    assert.match(get('conversation-list').items[0].items[0].items[1].textContent,
      language === 'en' ? /Recent/ : /最近活跃/);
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

test('侧栏与会话配置卡命名预设应用、粘性回落警告与中英文切换', async (t) => {
  const get = view(t);
  const calls = [];
  const conversationId = '12345678-1234-4123-8123-123456789abc';
  const keys = ['engine', 'model', 'dshModel', 'dshEffort', 'dshTeam', 'claudeModel', 'claudeEffort',
    'paused', 'outputDirectory', 'opencodeMaxOutputTokens', 'dshMaxOutputTokens', 'claudeMaxOutputTokens'];
  const inherited = {
    enabled: true, engine: 'opencode', model: 'demo/a', dshModel: null, dshEffort: 'low', dshTeam: true,
    claudeModel: null, claudeEffort: null, opencodeMaxOutputTokens: 128000, dshMaxOutputTokens: 64000,
    claudeMaxOutputTokens: 128000, outputDirectory: 'opencode-output',
  };
  let savedOverrides = Object.fromEntries(keys.map((key) => [key, null]));
  const presets = [
    { id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001', name: 'Claude 高推理', engine: 'claude',
      claudeModel: 'opus', claudeEffort: 'high', maxOutputTokens: 64000, updatedAt: 1 },
    { id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000002', name: '失效预设', engine: 'opencode',
      model: 'demo/gone#max', maxOutputTokens: null, updatedAt: 2 },
  ];
  function state() {
    return {
      conversationId, workspace, title: '示例会话', updatedAt: 1,
      saved: keys.some((key) => savedOverrides[key] !== null), alias: '', inherited: { ...inherited },
      overrides: { ...savedOverrides }, hiddenOverrides: [],
      overridesSummary: { engine: savedOverrides.engine ?? null, model: savedOverrides.model ?? null,
        paused: savedOverrides.paused === true, outputDirectory: savedOverrides.outputDirectory ?? null },
      effective: { enabled: true, engine: savedOverrides.engine || inherited.engine,
        model: savedOverrides.model ?? inherited.model, maxOutputTokens: 128000, outputDirectory: 'opencode-output' },
    };
  }
  const request = async (name, args = {}) => {
    calls.push(name + ':' + (args.action ?? args.engine ?? ''));
    if (name === 'opencode_preset' && args.action === 'list') return { presets };
    if (name === 'opencode_list_models' && args.engine === 'claude') {
      return { models: ['sonnet', 'opus'], names: { opus: 'Opus' }, efforts: ['low', 'high', 'max'] };
    }
    if (name === 'opencode_list_models') return { models: ['demo/a', 'demo/b'], variants: { 'demo/a': ['max'] } };
    assert.equal(name, 'opencode_conversation');
    if (args.action === 'list') return { conversations: [{ conversationId, workspace, title: '示例会话', alias: '', updatedAt: 1, saved: false, hiddenOverrides: [], overridesSummary: { engine: null, model: null, paused: false, outputDirectory: null } }] };
    if (args.action === 'save') {
      if (args.overrides) {
        for (const key of keys) {
          if (Object.hasOwn(args.overrides, key)) savedOverrides[key] = args.overrides[key] ?? null;
        }
      }
      return state();
    }
    return state();
  };
  const editor = conversationEditor(request, feedback, () => {});
  editor.reset('panel');
  await get('scope-conversation').listeners.click();
  for (let index = 0; index < 6; index++) await flush();
  get('conversation-id').value = conversationId;
  await get('conversation-load').listeners.click();
  for (let index = 0; index < 6; index++) await flush();
  assert.equal(get('conversation-preset-select').items.length, 3);
  assert.equal(get('conversation-preset-select').items[0].textContent, '选择预设…');
  assert.equal(get('conversation-preset-apply').disabled, true);

  get('conversation-preset-select').value = presets[1].id;
  get('conversation-preset-select').listeners.change();
  get('conversation-preset-apply').listeners.click();
  for (let index = 0; index < 8; index++) await flush();
  assert.match(get('conversation-preset-note').textContent, /demo\/gone/);
  assert.match(get('conversation-preset-note').textContent, /保留/);
  assert.equal(savedOverrides.engine, null);
  const count = calls.length;
  for (const language of ['en', 'zh-CN']) {
    setLanguage(language);
    editor.relocalize();
    assert.equal(get('conversation-preset-select').items[0].textContent,
      language === 'en' ? 'Select a preset…' : '选择预设…');
    assert.match(get('conversation-preset-note').textContent,
      language === 'en' ? /not in the local model list.*Existing settings were kept/ : /demo\/gone.*保留/);
    assert.equal(get('conversation-preset-name').disabled, false);
  }
  assert.equal(calls.length, count);

  get('conversation-preset-select').value = presets[0].id;
  get('conversation-preset-select').listeners.change();
  get('conversation-preset-apply').listeners.click();
  for (let index = 0; index < 8; index++) await flush();
  assert.equal(savedOverrides.engine, 'claude');
  assert.equal(savedOverrides.claudeModel, 'opus');
  assert.equal(savedOverrides.claudeEffort, 'high');
  assert.equal(savedOverrides.claudeMaxOutputTokens, 64000);
  assert.match(get('conversation-preset-note').textContent, /已应用到本会话/);
  setLanguage('en');
  editor.relocalize();
  assert.match(get('conversation-preset-note').textContent, /Applied\. Choose “Use saved chat settings” before a run\./);
  setLanguage('zh-CN');
});

test('内联会话配置卡预设提示与模型列表在英文下完整翻译', async (t) => {
  const get = view(t);
  const conversationId = '12345678-1234-4123-8123-123456789abd';
  const keys = ['engine', 'model', 'dshModel', 'dshEffort', 'dshTeam', 'claudeModel', 'claudeEffort',
    'paused', 'outputDirectory', 'opencodeMaxOutputTokens', 'dshMaxOutputTokens', 'claudeMaxOutputTokens'];
  const inherited = {
    enabled: true, engine: 'opencode', model: 'demo/a', dshModel: null, dshEffort: null, dshTeam: null,
    claudeModel: null, claudeEffort: null, opencodeMaxOutputTokens: 128000, dshMaxOutputTokens: 128000,
    claudeMaxOutputTokens: 128000, outputDirectory: 'opencode-output',
  };
  const overrides = Object.fromEntries(keys.map((key) => [key, null]));
  const presets = [
    { id: 'bbbbbbbb-bbbb-4bbb-8bbb-000000000001', name: 'Claude high', engine: 'claude',
      claudeModel: 'opus', claudeEffort: 'high', maxOutputTokens: 64000, updatedAt: 1 },
    { id: 'bbbbbbbb-bbbb-4bbb-8bbb-000000000002', name: 'Missing', engine: 'opencode',
      model: 'demo/gone#max', maxOutputTokens: null, updatedAt: 2 },
  ];
  function state() {
    const engine = overrides.engine || inherited.engine;
    return {
      conversationId, workspace, title: 'Inline chat', updatedAt: 1,
      saved: keys.some((key) => overrides[key] !== null), alias: '', inherited: { ...inherited },
      overrides: { ...overrides }, hiddenOverrides: [],
      overridesSummary: { engine: overrides.engine ?? null, model: overrides.model ?? null,
        paused: overrides.paused === true, outputDirectory: overrides.outputDirectory ?? null },
      effective: { enabled: true, engine, model: engine === 'opencode' ? (overrides.model ?? inherited.model) : '',
        maxOutputTokens: 128000, outputDirectory: 'opencode-output' },
    };
  }
  const request = async (name, args = {}) => {
    if (name === 'opencode_list_models' && args.engine === 'claude') {
      return { models: ['sonnet', 'opus'], names: { opus: 'Opus' }, efforts: ['low', 'high', 'max'] };
    }
    if (name === 'opencode_list_models') return { models: ['demo/a', 'demo/b'], variants: { 'demo/a': ['max'] } };
    assert.equal(name, 'opencode_conversation');
    if (args.action === 'save') {
      for (const key of keys) {
        if (Object.hasOwn(args.overrides ?? {}, key)) overrides[key] = args.overrides[key] ?? null;
      }
    }
    return state();
  };
  const sessionCard = sessionConfigView({ request, onViewChange() {} });
  const token = '99999999-9999-4999-8999-999999999999';
  sessionCard.open({
    sessionToken: token, conversation: state(), proposedOverrides: null, presets,
    language: 'zh-CN', pluginVersion: '5.2.0',
  });
  for (let index = 0; index < 8; index++) await flush();
  get('session-preset-select').value = presets[1].id;
  get('session-preset-select').listeners.change();
  get('session-preset-apply').listeners.click();
  for (let index = 0; index < 8; index++) await flush();
  assert.match(get('session-preset-note').textContent, /demo\/gone/);
  assert.match(get('session-preset-note').textContent, /保留/);
  setLanguage('en');
  sessionCard.relocalize();
  assert.match(get('session-preset-note').textContent, /not in the local model list.*Existing settings were kept/);
  assert.equal(get('session-preset-select').items[0].textContent, 'Select a preset…');
  assert.equal(overrides.engine, null);
  setLanguage('zh-CN');
  sessionCard.open({
    sessionToken: token, conversation: state(), presets,
    proposedOverrides: { engine: 'claude', claudeModel: 'opus', claudeEffort: 'high' },
    proposedPreset: { id: presets[0].id, name: 'Claude high' },
    language: 'zh-CN', pluginVersion: '5.2.0',
  });
  assert.equal(get('session-config-preset-source').textContent, '来源预设：Claude high');
  assert.equal(get('session-config-preset-source').hidden, false);
  setLanguage('en');
  sessionCard.relocalize();
  assert.equal(get('session-config-preset-source').textContent, 'Source preset: Claude high');
  get('session-config-cancel').listeners.click();
  assert.equal(get('session-config-proposal').hidden, true);
  setLanguage('zh-CN');
  sessionCard.reset();
});
