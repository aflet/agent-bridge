import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import vm from 'node:vm';
import { plugin, project, packaged } from './helpers.mjs';
import { helpLinks } from '../src/help-links.mjs';
import { repairRequest } from '../src/ai-repair.mjs';
import { buildSync } from 'esbuild';

const source = buildSync({
  entryPoints: [path.join(project, 'src/card.mjs')], bundle: true, write: false,
  platform: 'node', format: 'cjs', external: ['@modelcontextprotocol/ext-apps'],
}).outputFiles[0].text;
const template = fs.readFileSync(path.join(plugin, packaged ? 'bundle' : 'src', 'card.html'), 'utf8');

// Exercise the actual event handlers with a fake MCP bridge and a deterministic clock.
function card(responses, host = {}) {
  const timers = new Map();
  const elements = new Map();
  const visibility = [];
  let app;
  let counter = 0;
  let calls = 0;
  class Element {
    constructor() { this.dataset = {}; this.listeners = {}; this.value = ''; }
    get childElementCount() { return this.items?.length ?? 0; }
    get children() { return this.items ?? []; }
    querySelectorAll() { return this.children.flatMap(child => child instanceof Element ? [child, ...child.querySelectorAll()] : []); }
    focus() { document.activeElement = this; this.focused = true; }
    select() { this.selected = true; }
    setAttribute(key, value) { this[key] = value; }
    addEventListener(type, handler) { this.listeners[type] = handler; }
    replaceChildren(...items) {
      this.items = items;
      for (const item of items) if (item instanceof Element) item.parent = this;
    }
    append(...items) { this.replaceChildren(...this.items ?? [], ...items); }
    replaceWith(item) { this.parent.replaceChildren(...this.parent.items.map((entry) => entry === this ? item : entry)); }
  }
  function element(id) {
    if (id !== 'body') assert.ok(template.includes('id="' + id + '"'), id);
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  }
  const bridge = {
    App: class {
      constructor() { app = this; }
      async connect() {}
      getHostContext() { return host.hostContext ?? {}; }
      getHostCapabilities() { return host.message ? { message: { text: {} } } : {}; }
      async sendMessage(payload, options) { return host.message(payload, options); }
      async openLink(params) { return host.openLink(params); }
      async callServerTool({ name, arguments: args }, options) {
        if (typeof responses === 'function') return { structuredContent: await responses(name, args, options) };
        assert.equal(name, 'opencode_job_status');
        const answer = responses[calls++];
        if (answer instanceof Error) throw answer;
        return { structuredContent: answer };
      }
    },
  };
  const document = {
    body: element('body'), getElementById: element, createElement: () => new Element(),
    hidden: false, addEventListener(type, fn) {
      assert.equal(type, 'visibilitychange');
      visibility.push(fn);
    },
  };
  async function hide(hidden) {
    document.hidden = hidden;
    for (const fn of visibility) fn();
    await flush();
  }
  vm.runInNewContext(source, {
    require: () => bridge,
    Date: host.Date ?? Date,
    navigator: { clipboard: host.clipboard },
    sessionStorage: host.sessionStorage,
    Option: class { constructor(label, value) { this.label = label; this.value = value; } },
    document,
    setTimeout(callback, ms) { timers.set(++counter, { callback, ms }); return counter; },
    clearTimeout(id) { timers.delete(id); },
  });
  const open = async (result = { _meta: { opencodeRun: { ticket: 'job' } } }) => { app.ontoolresult(result); await flush(); };
  const input = async (args) => { app.ontoolinput({ arguments: args }); await flush(); };
  async function tick() {
    assert.equal(timers.size, 1);
    const [id, { callback, ms }] = timers.entries().next().value;
    timers.delete(id);
    callback();
    await flush();
    return ms;
  }
  const refresh = async () => { element('refresh-run').listeners.click(); await flush(); };
  async function click(id) {
    await element(id).listeners.click();
    await flush();
  }
  async function tickAt(ms) {
    const entry = [...timers].find(([, job]) => job.ms === ms);
    assert.ok(entry, 'missing timer ' + ms);
    timers.delete(entry[0]);
    await entry[1].callback();
    await flush();
  }
  return { open, input, hide, tick, tickAt, click, refresh, element, timers, hostChange: context => app.onhostcontextchanged(context), teardown: () => app.onteardown(), calls: () => calls };
}

const running = { status: 'running', canStop: true };
const done = { status: 'done', summary: '[SUCCESS] 完成', exitCode: 0 };

const awaitingChoice = {
  ticket: 'one', status: 'awaiting_confirmation', plan: '交接方案',
  choice: { token: 'one-token', workspace: 'D:/projects/demo', goal: '交付文件', source: 'project',
    engine: 'opencode', conversationId: 'window-a', defaults: {
      opencode: { engine: 'opencode', model: 'fake/a', effort: 'max' },
      claude: { engine: 'claude', model: 'opus', effort: 'low' },
      dsh: { engine: 'dsh', model: 'provider/model', effort: 'high' },
    } },
};

test('跨目录交付首屏直接带出目标项目和真实文件，不提示只读授权或要求再次选目录', async () => {
  const workspace = 'D:/projects/deepseek_tihu';
  const file = workspace + '/99乘法表.pdf';
  const initial = { workspace, engine: 'claude', source: 'project', defaults: awaitingChoice.choice.defaults,
    output: workspace + '/artifacts', targets: [file], commands: [] };
  const access = { recommended: workspace, suggestions: [workspace], inputPaths: [workspace.toLowerCase()], inputs: [],
    targets: [file], output: 'D:/projects/demo/opencode-output', initial };
  const pending = { ...awaitingChoice, choice: { ...awaitingChoice.choice, access, source: 'global' } };
  let submitted;
  const models = [];
  const ui = card((name, args) => {
    if (name === 'opencode_job_status') return submitted ? running : pending;
    if (name === 'opencode_list_models') { models.push(args); return { models: ['opus'] }; }
    assert.equal(name, 'opencode_execution_choice');
    submitted = args;
    return { status: 'accepted', ticket: 'one' };
  }, { hostContext: { conversationId: 'window-a' } });
  await ui.open({ structuredContent: { status: 'awaiting_confirmation', ticket: 'one' } });
  const view = ui.element('execution-choice');
  const find = css => view.querySelectorAll().find(el => el.className === css);
  assert.match(textOf(view), /deepseek_tihu · 已带入项目配置/);
  assert.doesNotMatch(textOf(view), /建议切换|工作目录外|opencode-output|产物目录/);
  assert.equal(find('run-directory').value, workspace);
  assert.equal(find('access-folder').textContent, '工作目录 · ' + workspace);
  assert.equal(find('muted access-output').textContent, '交付文件 · ' + file);
  assert.ok(!find('access-settings').open && !find('access-extras').open);
  assert.equal(find('scope-item'), undefined);
  assert.equal(models.length, 1);
  assert.equal(models[0].workspace, workspace);
  assert.equal(models[0].engine, 'claude');
  assert.equal(submitted, undefined);
  assert.equal(findButton(view, '确认执行').disabled, false);
  await control(view, '确认执行')();
  await flush();
  assert.deepEqual(JSON.parse(JSON.stringify(submitted.selection)), initial.defaults.claude);
  assert.deepEqual(JSON.parse(JSON.stringify(submitted.access)), { workspace, permissionMode: 'smart', readPaths: [] });
});

test('输入和交付分开显示，外部只读项随本次确认，记住权限需明确勾选', async () => {
  const workspace = 'D:/B';
  const file = 'D:/A/材料.txt', folder = 'D:/A/附件', manual = 'D:/other/readme.txt';
  const initial = { workspace, engine: 'opencode', source: 'project', defaults: awaitingChoice.choice.defaults,
    output: workspace, targets: [workspace + '/成品.pdf'] };
  const access = { initial, suggestions: [workspace], inputPaths: [file, folder], inputs: [file],
    suggestedReads: [{ path: file, directory: false }, { path: folder, directory: true, remembered: true }] };
  const pending = { ...awaitingChoice, choice: { ...awaitingChoice.choice, access } };
  for (const remember of [false, true]) {
    let submitted;
    const ui = card((name, args) => {
      if (name === 'opencode_job_status') return submitted ? running : pending;
      if (name === 'opencode_list_models') return { models: [] };
      assert.equal(name, 'opencode_execution_choice');
      submitted = args;
      return { status: 'accepted', ticket: 'one' };
    }, { hostContext: { conversationId: 'window-a' } });
    await ui.open({ structuredContent: { status: 'awaiting_confirmation', ticket: 'one' } });
    const view = ui.element('execution-choice');
    const find = css => view.querySelectorAll().find(el => el.className === css);
    assert.ok(!find('access-settings').open && !find('access-extras').open);
    assert.match(textOf(view), /只读文件 · D:\/A\/材料\.txt/);
    assert.match(textOf(view), /只读目录（含子目录） · D:\/A\/附件 · 项目已记住/);
    assert.match(textOf(view), /交付文件 · D:\/B\/成品\.pdf/);
    assert.doesNotMatch(textOf(view), /工作目录外/);
    const [first, second, save] = view.querySelectorAll().filter(el => el.type === 'checkbox');
    assert.ok(first.checked && second.checked && !save.checked);
    assert.equal(submitted, undefined);
    if (remember) {
      find('extra-input').value = manual;
      save.checked = true;
    }
    await control(view, '确认执行')();
    await flush();
    assert.deepEqual(JSON.parse(JSON.stringify(submitted.access)), {
      workspace, permissionMode: 'smart', readPaths: [file, folder, ...(remember ? [manual] : [])],
      readPreview: [{ path: file, directory: false }, { path: folder, directory: true }],
      ...(remember && { rememberReads: true }),
    });
  }
});

test('重挂同一张卡片保留取消的必要输入，缺少授权时禁止确认，不恢复长期授权', async () => {
  const cache = new Map();
  const sessionStorage = { setItem: (key, value) => cache.set(key, value),
    getItem: key => cache.get(key) ?? null, removeItem: key => cache.delete(key) };
  const expiresAt = Date.now() + 300_000;
  const file = 'D:/A/input.txt', folder = 'D:/A/docs';
  let submitted;
  async function mount(ticket = 'one', expiry = expiresAt, workspace = 'D:/B') {
    const access = { inputPaths: [file, folder], inputs: [file], suggestions: [], output: workspace,
      suggestedReads: [{ path: file, directory: false }, { path: folder, directory: true }] };
    const pending = { ...awaitingChoice, ticket, choice: { ...awaitingChoice.choice, expiresAt: expiry, workspace, access } };
    const ui = card((name, args) => {
      if (name === 'opencode_job_status') return submitted ? running : pending;
      if (name === 'opencode_list_models') return { models: [] };
      assert.equal(name, 'opencode_execution_choice');
      submitted = args;
      return { status: 'accepted', ticket };
    }, { sessionStorage });
    await ui.open({ structuredContent: { status: 'awaiting_confirmation', ticket } });
    const view = ui.element('execution-choice');
    const [input, directory, remember] = view.querySelectorAll().filter(el => el.type === 'checkbox');
    return { ui, view, input, directory, remember, confirm: findButton(view, '确认执行') };
  }
  const first = await mount();
  first.input.checked = false;
  first.input.listeners.change();
  assert.equal(first.confirm.disabled, true);
  assert.match(textOf(first.view), /请勾选必要的只读输入/);
  await control(first.view, '确认执行')();
  assert.equal(submitted, undefined);
  first.remember.checked = true;
  await control(first.view, 'Claude Code')();
  await first.ui.teardown();
  assert.doesNotMatch([...cache.values()].join(''), /one-token|rememberReads|D:\/A\/docs/);
  const next = await mount();
  assert.ok(!next.input.checked && next.directory.checked && !next.remember.checked);
  assert.equal(next.confirm.disabled, true);
  assert.equal(findButton(next.view, 'Claude Code')['aria-pressed'], 'true');
  assert.ok((await mount('another')).input.checked);
  assert.ok((await mount('one', expiresAt, 'D:/other')).input.checked);
  next.input.checked = true;
  next.input.listeners.change();
  assert.equal(next.confirm.disabled, false);
  assert.doesNotMatch(textOf(next.view), /请勾选必要的只读输入/);
  next.input.checked = false;
  next.input.listeners.change();
  assert.ok((await mount('one', expiresAt + 1000)).input.checked);
  const extra = next.view.querySelectorAll().find(el => el.className === 'extra-input');
  extra.value = 'D:/A';
  extra.listeners.input();
  assert.equal(next.confirm.disabled, false);
  await control(next.view, '确认执行')();
  await flush();
  assert.deepEqual([...submitted.access.readPaths], [folder, 'D:/A']);
  assert.equal(submitted.access.rememberReads, undefined);
});

test('被阻止的输入不预选，取消勾选后切换权限模式不重置，严格模式不授权', async () => {
  const file = 'D:/A/input.txt', blocked = 'D:/A/blocked';
  const access = { inputPaths: [file, blocked], inputs: [file], suggestions: [], output: 'D:/out',
    suggestedReads: [{ path: file, directory: false }, { path: blocked, directory: true, blocked: true }] };
  const pending = { ...awaitingChoice, choice: { ...awaitingChoice.choice, access } };
  let submitted;
  const ui = card((name, args) => {
    if (name === 'opencode_job_status') return pending;
    if (name === 'opencode_list_models') return { models: [] };
    submitted = args;
    return { status: 'cancelled', ticket: 'one' };
  }, { hostContext: { conversationId: 'window-a' } });
  await ui.open({ structuredContent: { status: 'awaiting_confirmation', ticket: 'one' } });
  const view = ui.element('execution-choice');
  const boxes = () => view.querySelectorAll().filter(el => el.type === 'checkbox');
  const [first, second, save] = boxes();
  assert.ok(first.checked && !second.checked && second.disabled && !save.checked);
  assert.match(textOf(view), /已阻止，请先在「授权管理」撤销/);
  assert.equal(findButton(view, '确认执行').disabled, true);
  first.checked = false;
  first.listeners.change();
  const mode = view.querySelectorAll().find(el => el.className === 'run-mode');
  mode.value = 'strict';
  mode.listeners.change();
  assert.match(textOf(view), /严格模式无法读取/);
  assert.equal(findButton(view, '确认执行').disabled, true);
  mode.value = 'ask';
  mode.listeners.change();
  assert.ok(boxes().every(box => !box.checked));
  assert.ok(save.parent.hidden);
  access.suggestedReads = [{ path: file, directory: false }, { path: blocked, directory: true }];
  await control(view, '重新检查权限')();
  await flush();
  assert.ok(!boxes()[0].checked && boxes()[1].checked);
  assert.doesNotMatch(textOf(view), /已阻止|重新检查权限/);
  assert.equal(submitted, undefined);
  await control(view, '取消')();
  await flush();
  assert.equal(submitted.action, 'cancel');
  assert.equal(submitted.access, undefined);
});

test('自动带入工程仍要求确认新目录检查命令，手动恢复原目录后沿用原项目', async () => {
  const original = awaitingChoice.choice;
  const workspace = 'D:/V104';
  const initial = { workspace, engine: 'claude', defaults: original.defaults, output: workspace,
    commands: [{ directory: workspace, command: 'Get-Location' }], checkApproval: 'new-directory-only' };
  const access = { initial, recommended: workspace, suggestions: [workspace], inputs: [], inputPaths: [] };
  let submitted;
  const ui = card((name, args) => {
    if (name === 'opencode_job_status') return submitted ? running : { ...awaitingChoice, choice: { ...original, access } };
    if (name === 'opencode_list_models') return { models: ['fake/a', 'opus'] };
    if (name === 'opencode_execution_preview') {
      assert.equal(args.workspace, original.workspace);
      return { ...original, output: original.workspace };
    }
    assert.equal(name, 'opencode_execution_choice');
    submitted = args;
    return { status: 'accepted', ticket: 'one' };
  }, { hostContext: { conversationId: 'window-a' } });
  await ui.open({ structuredContent: { status: 'awaiting_confirmation', ticket: 'one' } });
  const view = ui.element('execution-choice');
  assert.equal(findButton(view, '确认执行').disabled, true);
  assert.match(textOf(view), /Get-Location/);
  await control(view, '恢复原目录')();
  await ui.tickAt(0);
  assert.equal(findButton(view, '确认执行').disabled, false);
  await control(view, '确认执行')();
  await flush();
  assert.equal(submitted.selection.engine, original.engine);
  assert.equal(submitted.access.workspace, original.workspace);
  assert.equal(submitted.access.checkApproval, undefined);
});

test('换目录带入目标配置，权限确认时展开原卡，答复后释放，不重复确认', async () => {
  const workspace = 'D:/projects/V104';
  const manual = 'D:/docs/manual.txt';
  const access = { recommended: workspace, suggestions: [workspace], inputPaths: [manual], inputs: [manual], output: 'D:/out', queue: { position: 1, conflict: true } };
  const pending = { ...awaitingChoice, choice: { ...awaitingChoice.choice, access, permissionMode: 'smart' } };
  const permission = { token: 'op-token', workspace, kind: 'execute', command: 'Get-Location', conversationId: 'window-a',
    paths: [], expiresAt: Date.now() + 300000 };
  let submitted, allowed;
  const ui = card((name, args) => {
    if (name === 'opencode_job_status') return submitted
      ? { ...running, engine: 'opencode', permission: allowed ? undefined : permission } : pending;
    if (name === 'opencode_execution_preview') return { workspace, output: 'D:/build', targets: ['D:/build/firmware.bin'], engine: 'opencode',
      defaults: pending.choice.defaults, source: 'project' };
    if (name === 'opencode_list_models') return { models: ['fake/a'] };
    if (name === 'opencode_execution_choice') {
      submitted = args;
      return { status: 'accepted', ticket: 'one' };
    }
    assert.equal(name, 'opencode_permission');
    assert.equal(allowed, undefined);
    allowed = args;
    return { handled: true };
  }, { hostContext: { conversationId: 'window-a' } });
  await ui.open({ structuredContent: { status: 'awaiting_confirmation', ticket: 'one' } });
  const view = ui.element('execution-choice');
  assert.match(textOf(view), /排队/);
  assert.match(textOf(view), /目标工程与当前目录不同/);
  await control(view, '切换到 ' + workspace)();
  assert.equal(findButton(view, '确认执行').disabled, true);
  await ui.tickAt(0);
  assert.match(textOf(view), /D:\/build/);
  assert.match(textOf(view), /firmware\.bin/);
  assert.doesNotMatch(textOf(view), /目标工程与当前目录不同/);
  const elements = view.querySelectorAll();
  elements.find(el => el.className === 'extra-input').value = manual;
  const mode = elements.find(el => el.className === 'run-mode');
  mode.value = 'ask';
  mode.listeners.change();
  await control(view, '确认执行')();
  await flush();
  assert.deepEqual(JSON.parse(JSON.stringify(submitted.access)), { workspace, permissionMode: 'ask', readPaths: [manual] });
  assert.match(textOf(view), /Get-Location/);
  assert.equal(ui.element('last').textContent, '等待权限确认');
  assert.equal(ui.element('last').className, 'agent-bridge-one');
  assert.equal(findButton(view, '本次任务允许读取此文件'), undefined);
  const allow = control(view, '仅允许一次');
  await Promise.all([allow(), allow()]);
  await flush();
  assert.deepEqual(JSON.parse(JSON.stringify(allowed)), { ticket: 'one', token: 'op-token', decision: 'once', conversationId: 'window-a' });
  assert.equal(view.hidden, true);
  assert.equal(ui.element('last').className, '');
});

test('权限卡只为可复用的完整命令提供任务与项目选择，显式升级权限仅限本次', async () => {
  for (const [label, decision] of [['总是允许', 'always'], ['总是拒绝', 'block'], ['本次任务允许', 'task'], ['拒绝', 'deny']]) {
    const reusable = decision !== 'deny';
    const command = 'git status --short';
    const permission = { kind: 'execute', token: 'tok', paths: [], workspace: 'D:/workspace', command, reusable,
      expiresAt: Date.now() + 60000, conversationId: 'window-a', ...(reusable
        ? { rule: { kind: 'execute', value: command, engine: 'opencode', tool: 'shell' } }
        : { sandbox: 'danger-full-access' }) };
    const replies = [];
    const ui = card((name, args) => {
      if (name === 'opencode_job_status') return { ...running, ticket: 'job', engine: 'opencode',
        ...(!replies.length && { permission }) };
      assert.equal(name, 'opencode_permission');
      replies.push(args);
      return { handled: true };
    }, { hostContext: { conversationId: 'window-a' } });
    await ui.open();
    const view = ui.element('execution-choice');
    if (reusable) assert.match(textOf(view), /本项目中此执行器的这条完整命令/);
    else {
      assert.match(textOf(view), /danger-full-access/);
      assert.equal(findButton(view, '总是允许'), undefined);
      assert.equal(findButton(view, '本次任务允许'), undefined);
    }
    await control(view, label)();
    await flush();
    assert.equal(replies.length, 1);
    assert.equal(replies[0].decision, decision);
    assert.equal(replies[0].token, 'tok');
  }
});

test('Harness 命令权限提示只对应当前工作目录和所选执行器', async () => {
  const access = { suggestions: [], inputs: [], inputPaths: [], output: 'D:/out' };
  const pending = { ...awaitingChoice, choice: { ...awaitingChoice.choice, access, permissionMode: 'smart' } };
  let release;
  const ui = card((name, args) => {
    if (name === 'opencode_job_status') return pending;
    if (name === 'opencode_list_models') return { models: [] };
    assert.equal(name, 'opencode_execution_preview');
    assert.equal(args.inspectHarness, true);
    assert.equal(args.workspace, pending.choice.workspace);
    return new Promise(resolve => { release = resolve; });
  }, { hostContext: { conversationId: 'window-a' } });
  await ui.open({ structuredContent: { status: 'awaiting_confirmation', ticket: 'one' } });
  const view = ui.element('execution-choice');
  await control(view, 'Harness')();
  await flush();
  assert.equal(findButton(view, '确认执行').disabled, true);
  release({ harnessAcl: 'risk' });
  await flush();
  assert.match(textOf(view), /无法在此目录启动沙箱命令/);
  assert.equal(findButton(view, '确认执行').disabled, false);
  await control(view, 'OpenCode')();
  await flush();
  assert.doesNotMatch(textOf(view), /无法在此目录启动沙箱命令/);
});

test('本次会话配置保留用户正在编辑的三项，确认后才提交，运行卡不再显示编辑器', async () => {
  let decision;
  let loads = 0;
  const ui = card((name, args) => {
    if (name === 'opencode_job_status') return decision ? { ...running, engine: 'dsh', configSource: 'once' } : awaitingChoice;
    if (name === 'opencode_list_models') {
      loads++;
      assert.equal(args.choice.token, 'one-token');
      return { models: ['fake/a', 'fake/b'], variants: { 'fake/a': ['max'], 'fake/b': ['high'] } };
    }
    assert.equal(name, 'opencode_execution_choice');
    assert.equal(decision, undefined);
    decision = args;
    return { status: 'accepted', ticket: 'one' };
  });
  await ui.open({ structuredContent: { status: 'awaiting_confirmation', ticket: 'one' } });
  const host = ui.element('execution-choice');
  assert.equal(ui.element('status-title').textContent, '本次会话配置');
  assert.equal(ui.element('last').textContent, '待确认');
  assert.equal(ui.element('last').className, 'agent-bridge-one');
  assert.match(textOf(host), /已带入项目配置/);
  const fields = host.items[0].items.find(item => item.className === 'choice-fields');
  const [model, effort] = fields.items.map(field => field.items[1]);
  assert.equal(model.value, 'fake/a');
  assert.equal(effort.value, 'max');
  await control(host, 'Harness')();
  await flush();
  assert.equal(model.value, 'provider/model');
  assert.equal(effort.value, 'high');
  effort.value = 'max';
  effort.listeners.change();
  await ui.tickAt(5000);
  assert.equal(loads, 2);
  assert.equal(effort.value, 'max');
  assert.equal(decision, undefined);
  const confirm = control(host, '确认执行');
  await Promise.all([confirm(), confirm()]);
  await flush();
  assert.deepEqual(JSON.parse(JSON.stringify(decision)), { ticket: 'one', token: 'one-token', action: 'confirm',
    selection: { engine: 'dsh', model: 'provider/model', effort: 'max' } });
  assert.equal(host.hidden, true);
  assert.match(ui.element('run-config-source').textContent, /仅本次执行/);
  assert.equal(ui.element('last').textContent, '执行中');
  assert.equal(ui.element('last').className, '');
});

test('宿主重新挂载卡片只恢复同一待确认任务的选择，新任务仍使用项目默认值', async () => {
  const cache = new Map();
  const sessionStorage = { setItem: (key, value) => cache.set(key, value),
    getItem: key => cache.get(key) ?? null, removeItem: key => cache.delete(key) };
  const initial = Date.now() + 1800000;
  async function mount(ticket, expiresAt) {
    const ui = card(name => name === 'opencode_job_status'
      ? { ...awaitingChoice, ticket, choice: { ...awaitingChoice.choice, expiresAt } }
      : { models: ['fake/a', 'provider/model'] }, { sessionStorage });
    await ui.open({ structuredContent: { ticket, status: 'awaiting_confirmation' } });
    return ui;
  }
  const first = await mount('job', initial);
  await control(first.element('execution-choice'), 'Harness')();
  await first.teardown();
  assert.doesNotMatch([...cache.values()].join(''), /one-token/);
  const selected = (ui, engine) => findButton(ui.element('execution-choice'), engine)['aria-pressed'];
  assert.equal(selected(await mount('job', initial), 'Harness'), 'true');
  assert.equal(selected(await mount('another', initial), 'OpenCode'), 'true');
  assert.equal(selected(await mount('job', initial + 1000), 'OpenCode'), 'true');
});

test('聊天切换后旧卡不能代为确认，取消不提交选择，模型列表出错也能取消', async () => {
  let cancelled;
  const ui = card((name, args) => {
    if (name === 'opencode_job_status') return cancelled ? { status: 'stopped', cancelledBeforeStart: true } : awaitingChoice;
    if (name === 'opencode_list_models') throw new Error('offline');
    assert.equal(name, 'opencode_execution_choice');
    cancelled = args;
    return { status: 'stopped', cancelledBeforeStart: true };
  }, { hostContext: { conversationId: 'window-a' } });
  await ui.open({ structuredContent: { status: 'awaiting_confirmation', ticket: 'one' } });
  const host = ui.element('execution-choice');
  assert.match(textOf(host), /模型列表暂时不可用/);
  const stale = control(host, '确认执行');
  ui.hostChange({ conversationId: 'window-b' });
  assert.equal(host.hidden, true);
  await stale();
  assert.equal(cancelled, undefined);
  ui.hostChange({ conversationId: 'window-a' });
  await control(host, '取消')();
  await flush();
  assert.equal(cancelled.action, 'cancel');
  assert.equal(cancelled.selection, undefined);
  assert.equal(host.hidden, true);
});

test('宿主回放交接回执时，排队、执行、结束和设置面板均不提供自动展开标记', async () => {
  const ticket = '11223344-1234-4567-abcd-001122334455';
  let current = { status: 'queued' };
  const ui = card(() => current);
  await ui.open({ structuredContent: { status: 'awaiting_confirmation', ticket } });
  assert.equal(ui.element('last').className, '');
  current = running;
  await ui.open({ structuredContent: { status: 'accepted', ticket } });
  assert.equal(ui.element('last').className, '');
  await ui.open({ structuredContent: { status: 'skipped', ticket: null } });
  assert.equal(ui.element('last').className, '');
  current = done;
  await ui.open({ _meta: { opencodeRun: { ticket } } });
  assert.equal(ui.element('last').className, '');
  await ui.open({ _meta: { opencodePanel: 'settings' } });
  assert.equal(ui.element('last').className, '');
});

test('后台工具一交接就在原会话显示状态，收到任务编号后继续跟踪同一任务', async () => {
  const execution = { workspace: 'C:\\project', requestId: 'this-turn' };
  const lookups = [];
  let completed = false;
  const ui = card((name, args) => {
    assert.equal(name, 'opencode_job_status');
    lookups.push(args);
    if (lookups.length === 1) return { status: 'starting' };
    if (args.execution) return { ...running, ticket: 'job' };
    return completed ? done : running;
  });
  await ui.input({ ...execution, plan: { goal: '生成产物', steps: ['保存文件'] } });
  assert.equal(ui.element('last').textContent, '启动中');
  assert.deepEqual(JSON.parse(JSON.stringify(lookups[0])), { execution });
  await ui.tick();
  assert.equal(ui.element('last').textContent, '执行中');
  assert.equal(ui.element('stop-run').hidden, false);
  await ui.tick();
  assert.equal(lookups[2].ticket, 'job');
  ui.element('handoff-plan').open = true;
  completed = true;
  await ui.open();
  assert.equal(ui.element('handoff-plan').open, true);
  assert.match(ui.element('last').textContent, /^执行完成/);
  assert.equal(ui.timers.size, 0);
  await ui.teardown();
});

test('验收徽标区分执行完成、通过、失败与证据不足，未核实不显示绿色成功或自动重试', async () => {
  for (const [status, verdict, label] of [
    ['done', 'passed', '验收通过'], ['done', 'reported', '执行完成'],
    ['failed', 'failed', '验收失败'], ['unknown', 'unverified', '无法确认'],
  ]) {
    const state = { ...done, status, acceptance: { status: verdict, message: '核对结果' } };
    const ui = card((name) => {
      if (name === 'opencode_job_status') return state;
      if (name === 'opencode_switch') return { ...panelData(name), last: state };
      if (name === 'opencode_history') return { items: [{ ticket: 'test', createdAt: 1, ...state }], page: 1, pages: 1, total: 1 };
      return panelData(name);
    });
    await ui.open();
    assert.equal(ui.element('last').textContent, label);
    assert.equal(ui.timers.size, 0);
    assert.equal(ui.element('run-result').items.some(row => row.dataset.level === 'success'), verdict === 'passed');
    await ui.open({ _meta: { opencodePanel: 'panel' } });
    assert.equal(ui.element('last').textContent, label);
    await ui.click('nav-history');
    assert.equal(ui.element('history-list').items[0].items[0].items[0].items[1].textContent, label);
    await ui.teardown();
  }
});

test('Antigravity 审查流程的卡片显示执行报告与产物，不发送会话消息', async () => {
  let sent = 0;
  const ui = card([{ ...done, reviewOwner: 'antigravity', artifacts: ['C:\\project\\result.html'] }],
    { message() { sent++; return { isError: true }; } });
  await ui.open();
  assert.equal(sent, 0);
  assert.match(ui.element('last').textContent, /^执行完成/);
  assert.equal(ui.element('run-result').items.some(row => row.dataset.level === 'success'), false);
  assert.match(ui.element('run-result').items.flatMap(row => row.items).join('\n'), /result\.html/);
  assert.equal(ui.timers.size, 0);
});

test('本机核对未通过时，执行器自述不会显示绿色成功', async () => {
  const ui = card([{ status: 'failed', exitCode: 0, problem: '未找到交付文件', summary: '[SUCCESS] 已生成文件' }]);
  await ui.open();
  assert.equal(ui.element('last').dataset.state, 'failed');
  const lines = ui.element('run-result').items;
  assert.equal(lines[0].dataset.level, 'error');
  assert.equal(lines.some((line) => line.dataset.level === 'success'), false);
  assert.equal(ui.timers.size, 0);
});

test('任务卡显示版本、目录冲突和无活动提醒，收到事件后解除提醒，始终只查询状态', async () => {
  const version = '3.0.1';
  const stale = { startedAt: Date.now() - 520_000, lastEventAt: Date.now() - 310_000, current: '读取文件' };
  const ui = card([
    { status: 'queued', position: 1, conflict: true, pluginVersion: version },
    { ...running, activity: stale, pluginVersion: version },
    { ...running, activity: { ...stale, lastEventAt: Date.now() }, pluginVersion: version },
    { ...done, cleanupWarning: '文件保留', pluginVersion: version },
  ]);
  await ui.open();
  assert.match(ui.element('status-title').textContent, /v3\.0\.1/);
  assert.match(ui.element('activity-title').textContent, /等待工作目录/);
  await ui.tick();
  assert.match(ui.element('activity-title').textContent, /无新活动/);
  assert.equal(ui.element('stop-run').hidden, false);
  assert.equal(ui.element('run-activity').dataset.idle, 'true');
  await ui.tick();
  assert.equal(ui.element('activity-title').textContent, '读取文件');
  assert.equal(ui.element('run-activity').dataset.idle, 'false');
  await ui.tick();
  assert.equal(ui.element('run-result').items.at(-1).dataset.level, 'warning');
  assert.equal(ui.timers.size, 0);
  assert.equal(ui.calls(), 4);
});

test('项目自检可选择目录并切回全局，切换后旧报告立即清空', async () => {
  const workspace = 'D:\\项目';
  const requests = [];
  const ui = card((name, args) => {
    if (name === 'opencode_switch') return { ...panelData(name), pluginVersion: '3.0.1' };
    if (name === 'opencode_project') return { projects: [{ workspace }] };
    if (name === 'opencode_self_check') {
      requests.push(args.workspace);
      return { checkedAt: Date.now(), project: args.workspace && { workspace }, checks: [
        { title: '目录', status: 'ok', message: '检查完成', rechecked: Boolean(args.workspace) },
      ] };
    }
    return panelData(name);
  });
  await ui.open({ _meta: { opencodePanel: 'demo' } });
  assert.equal(ui.element('plugin-current').textContent, 'v3.0.1');
  await ui.click('nav-diagnostics');
  assert.equal(ui.element('check-projects').items[0].value, workspace);
  const input = ui.element('check-workspace');
  input.value = workspace;
  await ui.click('run-check');
  assert.match(ui.element('check-feedback').textContent, /项目/);
  assert.match(textOf(ui.element('check-list')), /已自动复查/);
  input.value = '';
  input.listeners.input();
  assert.equal(ui.element('check-list').items.length, 0);
  await ui.click('run-check');
  assert.match(ui.element('check-feedback').textContent, /全局/);
  assert.doesNotMatch(textOf(ui.element('check-list')), /已自动复查/);
  assert.deepEqual(requests, [workspace, undefined]);
  await ui.teardown();
});

test('执行记录常显，区分未记录和独立执行，实时更新子智能体分工并在完成后保留', async () => {
  assert.match(template, /<section id="run-activity"/);
  const job = (state, team) => ({ ...state, engine: 'dsh', activity: {
    steps: 3, tools: 2, team, events: [{ label: '生成回复', at: Date.now() }],
  } });
  const group = status => ({ total: 2, members: [{ name: 'artist', role: '海浪设计', status }] });
  const ui = card([job(running), job(running, { total: 1, members: [] }), job(running, group('running')),
    new Error('临时断开'), job(done, group('done'))]);
  await ui.open();
  const events = () => textOf(ui.element('activity-events'));
  assert.match(events(), /子智能体未记录/);
  assert.doesNotMatch(events(), /独立执行/);
  await ui.tick();
  assert.match(events(), /独立执行.*子智能体 0 个/);
  await ui.tick();
  assert.match(events(), /子智能体 1 个.*artist.*海浪设计.*执行中/);
  await ui.tick();
  assert.equal(ui.element('run-activity').hidden, false);
  assert.match(events(), /子智能体 1 个.*artist.*海浪设计/);
  await ui.tick();
  assert.equal(ui.element('run-activity').hidden, false);
  assert.match(events(), /子智能体 1 个.*artist.*海浪设计.*执行完成/);
  await ui.teardown();
});

test('启动阶段逐步更新，就绪后显示等待响应，完成后仍有各段耗时', async () => {
  const since = Date.now();
  const stages = ['prepare', 'initialize', 'session', 'configure'];
  const durations = { prepare: 306, initialize: 2800, session: 1750, configure: 44 };
  const activity = { startedAt: since - 5300, current: '等待 OpenCode 响应', startup: { totalMs: 4900, durations } };
  const ui = card([
    ...stages.map((stage, i) => ({ status: 'starting', engine: 'opencode', canStop: true,
      activity: { startup: { stage, since, durations: Object.fromEntries(Object.entries(durations).slice(0, i)) } } })),
    { status: 'starting', canStop: true, activity },
    { ...done, activity, finishedAt: since },
  ]);
  await ui.open();
  for (const label of ['准备执行环境', '初始化 ACP', '创建会话', '配置模型与模式', '等待 OpenCode 响应']) {
    assert.ok(ui.element('activity-title').textContent.startsWith(label), label);
    await ui.tick();
  }
  assert.match(ui.element('activity-metrics').textContent, /启动 4.9 秒/);
  assert.match(textOf(ui.element('activity-events')), /准备 306 毫秒.*ACP 初始化 2.8 秒.*创建会话 1.75 秒.*配置 44 毫秒/);
  await ui.teardown();
});

test('排队卡片显示位置，运行期间每秒刷新真实事件，完成后保留统计', async () => {
  const activity = {
    current: '写入文件', steps: 3, tools: 7, startedAt: Date.now() - 3200,
    events: [{ label: '编辑文件', at: Date.now() - 1000 }, { label: '写入文件', at: Date.now() }],
  };
  const ui = card([
    { status: 'queued', position: 2, createdAt: Date.now(), canStop: true },
    { ...running, activity },
    { ...done, activity, finishedAt: Date.now() },
  ]);
  await ui.open();
  assert.equal(ui.element('activity-title').textContent, '队列第 2 位');
  assert.equal(ui.element('stop-run').textContent, '取消排队');
  assert.equal(await ui.tick(), 1000);
  assert.equal(ui.element('activity-title').textContent, '写入文件');
  assert.equal(ui.element('stop-run').textContent, '停止执行');
  assert.match(ui.element('activity-metrics').textContent, /3 步 · 工具调用 7 次/);
  assert.equal(ui.element('activity-events').items.length, 2);
  assert.equal(await ui.tick(), 1000);
  assert.equal(ui.element('activity-title').textContent, '执行记录');
  assert.equal(ui.timers.size, 0);
});

function panelData(name) {
  if (name === 'opencode_switch') return { enabled: true, model: 'fake/a', outputDirectory: 'reports' };
  if (name === 'opencode_update') return { current: '4.4.0', channel: 'stable', automatic: true };
  if (name === 'opencode_list_models') return { models: ['fake/a', 'fake/b'] };
  if (name === 'opencode_log_policy') return { days: 30 };
  throw new Error(name);
}

const panelResult = { _meta: { opencodePanel: 'demo' } };

test('授权管理按项目和类型筛选，切换语言保留内容，单条撤销只提交目标 ID', async () => {
  const first = 'D:/demo';
  const other = 'D:/archive/demo';
  const command = 'echo "<img src=x>"';
  const rules = [
    { workspace: first, kind: 'execute', value: command, engine: 'claude' },
    { workspace: first, kind: 'read', value: 'D:/docs/manual.pdf' },
    { workspace: first, kind: 'directory', value: 'D:/data' },
    { workspace: first, effect: 'deny', kind: 'execute', value: 'npm test', engine: 'dsh' },
    { workspace: other, kind: 'execute', value: command, engine: 'opencode' },
  ].map((rule, i) => ({ id: '17f85a88-3b75-4fef-93bc-ae85beaa000' + i, createdAt: 100, effect: 'allow', ...rule }));
  const calls = [];
  const ui = card((name, args) => {
    if (name === 'opencode_switch') return { ...panelData(name), language: args.language || 'zh-CN' };
    if (name === 'opencode_project') return { projects: [] };
    if (name !== 'opencode_permission_rules') return panelData(name);
    calls.push({ ...args });
    return { rules: rules.filter(rule => rule.id !== args.id) };
  });
  await ui.open(panelResult);
  assert.deepEqual(calls, []);
  await ui.click('scope-permissions');
  assert.deepEqual(calls, [{ panel: 'demo', action: 'list' }]);
  assert.equal(ui.element('scope-permissions')['aria-pressed'], 'true');
  assert.equal(ui.element('global-settings').hidden, true);
  const list = ui.element('permissions-list');
  assert.equal(list.childElementCount, rules.length);
  assert.match(textOf(list), /已允许.*Claude Code.*读取文件.*读取目录.*已阻止.*DeepSeek Harness.*OpenCode/);
  assert.ok(textOf(list).includes(command));
  const filter = (id, value) => {
    const select = ui.element('permissions-' + id);
    select.value = value;
    select.listeners.change();
  };
  filter('project', first);
  assert.equal(list.childElementCount, 4);
  assert.ok(!textOf(list).includes(other));
  for (const [type, match] of [['read', 'manual.pdf'], ['directory', 'D:/data'], ['deny', 'npm test'], ['execute', 'Claude Code']]) {
    filter('type', type);
    assert.equal(list.childElementCount, 1);
    assert.ok(textOf(list).includes(match));
  }
  control(list, '撤销')();
  control(list, '取消')();
  const language = ui.element('ui-language');
  language.value = 'en';
  await language.listeners.change();
  assert.equal(calls.length, 1);
  assert.equal(ui.element('permissions-project').value, first);
  assert.equal(list.childElementCount, 1);
  assert.ok(textOf(list).includes(command));
  control(list, 'Revoke')();
  await control(list, 'Confirm revoke')();
  assert.deepEqual(calls[1], { panel: 'demo', action: 'revoke', id: rules[0].id });
  assert.equal(list.childElementCount, 0);
  assert.match(ui.element('permissions-feedback').textContent, /No matching rules/);
  filter('project', '');
  assert.match(textOf(list), /OpenCode/);
  await ui.click('scope-project');
  assert.equal(ui.element('permissions-settings').hidden, true);
  assert.equal(ui.element('scope-permissions')['aria-pressed'], 'false');
  await ui.click('scope-permissions');
  await ui.click('scope-global');
  assert.equal(ui.element('global-settings').hidden, false);
  assert.equal(ui.element('permissions-settings').hidden, true);
  await ui.teardown();
});

test('授权管理撤销失败保留原规则，等待时阻止重复提交，刷新后显示空状态', async () => {
  const pending = Promise.withResolvers();
  let requests = 0;
  const ui = card((name, args) => {
    if (name !== 'opencode_permission_rules') return panelData(name);
    ++requests;
    if (args.action === 'revoke') return pending.promise;
    return { rules: requests === 1 ? [{ id: 'test-id', workspace: 'D:/project', createdAt: 10,
      effect: 'deny', kind: 'read', value: 'D:/docs/note.txt' }] : [] };
  });
  await ui.open(panelResult);
  await ui.click('scope-permissions');
  const list = ui.element('permissions-list');
  control(list, '撤销')();
  const revoke = control(list, '确认撤销');
  const attempt = revoke();
  assert.equal(ui.element('permissions-refresh').disabled, true);
  await revoke();
  assert.equal(requests, 2);
  pending.reject(new Error('disk busy'));
  await attempt;
  assert.match(textOf(list), /note.txt/);
  assert.match(ui.element('permissions-feedback').textContent, /撤销失败.*disk busy/);
  assert.equal(ui.element('permissions-refresh').disabled, false);
  await ui.click('permissions-refresh');
  assert.equal(list.childElementCount, 0);
  assert.match(ui.element('permissions-feedback').textContent, /暂无规则/);
  await ui.teardown();
});

test('引擎建议等待读取配置，随选择即时切换，保存失败时跟随选择回退', async () => {
  const initial = Promise.withResolvers();
  const save = Promise.withResolvers();
  const ui = card((name, args) => {
    if (name !== 'opencode_switch') return panelData(name);
    return args.engine ? save.promise : initial.promise;
  });
  await ui.open(panelResult);
  const tip = ui.element('engine-tip');
  const title = ui.element('engine-tip-title');
  const body = ui.element('engine-tip-body');
  assert.equal(tip.hidden, true);
  initial.resolve({ ...panelData('opencode_switch'), engine: 'claude', language: 'en' });
  await flush();
  assert.equal(tip.hidden, false);
  assert.equal(title.textContent, 'Follow project conventions');
  assert.match(body.textContent, /CLAUDE\.md/);
  const pending = ui.element('execution-engine').listeners.change({ target: { value: 'dsh' } });
  assert.equal(title.textContent, 'Split up the work');
  assert.match(body.textContent, /Agent teams.*\n.*first launch/);
  save.reject(new Error('read only'));
  await pending;
  assert.equal(ui.element('engine-claude').checked, true);
  assert.equal(title.textContent, 'Follow project conventions');
  assert.match(body.textContent, /CLAUDE\.md/);
  assert.match(ui.element('engine-feedback').textContent, /read only/);
  await ui.teardown();
});

test('Claude Code 按模型读取等级，支持全局、项目覆盖、继承和自定义 ID', async () => {
  const global = { ...panelData('opencode_switch'), engine: 'claude', claudeMaxOutputTokens: 5000 };
  let overrides = { model: null, outputDirectory: null, paused: false };
  const queries = [];
  const ui = card((name, args) => {
    if (name === 'opencode_list_models') {
      queries.push(args);
      return { models: ['sonnet', 'opus'], names: { sonnet: 'Sonnet' },
        efforts: args.claudeModel === 'sonnet' ? ['low', 'high'] : ['high', 'max'], currentEffort: 'high' };
    }
    if (name === 'opencode_switch') return Object.assign(global, args);
    if (name !== 'opencode_project') return panelData(name);
    if (args.action === 'list') return { projects: [] };
    if (args.action === 'save') overrides = args.overrides;
    return { workspace: args.workspace, global, overrides, saved: true, effective: { enabled: true } };
  });
  await ui.open(panelResult);
  const field = ui.element('execution-claude-model');
  const effort = ui.element('execution-claude-effort');
  assert.equal(field.disabled, false);
  assert.equal(ui.element('execution-output-tokens').value, '5000');
  assert.ok(field.items.some(o => o.value === 'sonnet'));
  assert.ok(effort.items.some(o => o.value === 'max'));
  effort.value = 'max';
  await effort.listeners.change();
  assert.equal(global.claudeEffort, 'max');
  field.value = 'sonnet';
  await field.listeners.change();
  await flush();
  assert.equal(global.claudeModel, 'sonnet');
  assert.equal(global.claudeEffort, null);
  assert.ok(!effort.items.some(o => o.value === 'max'));
  effort.value = 'high';
  await effort.listeners.change();
  await ui.click('scope-project');
  ui.element('project-path').value = 'D:\\项目';
  await ui.click('project-load');
  const model = ui.element('project-claude-model');
  const projectEffort = ui.element('project-claude-effort');
  assert.equal(model.disabled, false);
  assert.match(model.items[0].label, /sonnet/);
  model.value = 'opus';
  await model.listeners.change();
  await flush();
  projectEffort.value = 'max';
  await projectEffort.listeners.change();
  assert.match(ui.element('project-effective').textContent, /待保存.*Claude Code.*opus.*max/);
  await ui.click('project-save');
  assert.equal(overrides.claudeModel, 'opus');
  assert.equal(overrides.claudeEffort, 'max');
  model.value = '';
  await model.listeners.change();
  await ui.click('project-save');
  assert.equal(overrides.claudeModel, null);
  assert.equal(overrides.claudeEffort, null);
  await ui.click('scope-global');
  field.value = ':custom';
  await field.listeners.change();
  const custom = ui.element('execution-claude-custom');
  assert.equal(custom.hidden, false);
  custom.value = '--help';
  await custom.listeners.change();
  assert.equal(global.claudeModel, 'sonnet');
  custom.value = 'studio/other[1m]';
  await custom.listeners.change();
  await flush();
  assert.equal(global.claudeModel, 'studio/other[1m]');
  assert.equal(field.value, 'studio/other[1m]');
  assert.ok(queries.every(q => q.engine === 'claude'));
  assert.ok(queries.some(q => q.workspace && q.claudeModel === 'opus'));
  await ui.teardown();
});

test('失败卡片提供所有可切换引擎，取消后仍能确认使用 Claude Code 重试', async () => {
  const attempts = [];
  const ui = card((name, args) => {
    if (name === 'opencode_job_retry') {
      attempts.push({ ...args });
      return { ticket: 'next', engine: args.engine };
    }
    return args.ticket === 'job' ? { status: 'failed', engine: 'opencode', canRetry: true,
      retryEngines: ['dsh', 'claude'], retryEngine: 'dsh' } : { ...done, engine: 'claude', retryOf: 'job' };
  });
  await ui.open();
  const options = ui.element('retry-note');
  await control(options, '改用 DeepSeek Harness 重试')();
  await control(options, '取消')();
  await control(options, '改用 Claude Code 重试')();
  assert.deepEqual(attempts, []);
  await control(options, '确认重试')();
  assert.deepEqual(attempts, [{ ticket: 'job', engine: 'claude' }]);
  assert.match(ui.element('status-title').textContent, /Claude Code/);
  await ui.teardown();
});

test('最大输出 Token 随引擎切换，校验失败和写入失败回到已保存的数值', async () => {
  const state = { ...panelData('opencode_switch'), engine: 'dsh', dshEffort: 'max',
    dshMaxOutputTokens: 128000, opencodeMaxOutputTokens: 64000 };
  const writes = [];
  const ui = card((name, args) => {
    if (name !== 'opencode_switch') return panelData(name);
    const { panel, ...changes } = args;
    if (Object.keys(changes).length) writes.push(changes);
    if (changes.opencodeMaxOutputTokens) throw new Error('只读');
    return Object.assign(state, changes);
  });
  await ui.open(panelResult);
  const limit = ui.element('execution-output-tokens');
  assert.equal(ui.element('execution-token-field').hidden, false);
  assert.equal(limit.value, '128000');
  for (const value of ['0', '1.5', '', '-100']) {
    limit.value = value;
    await limit.listeners.change();
    assert.equal(limit.value, '128000');
    assert.match(ui.element('token-feedback').textContent, /正整数/);
  }
  limit.value = '112000';
  await limit.listeners.change();
  assert.deepEqual(writes, [{ dshMaxOutputTokens: 112000 }]);
  assert.equal(ui.element('execution-dsh-effort').value, 'max');
  const engine = ui.element('execution-engine');
  engine.value = 'opencode';
  await engine.listeners.change();
  assert.equal(limit.value, '64000');
  limit.value = '90000';
  await limit.listeners.change();
  assert.equal(limit.value, '64000');
  assert.match(ui.element('token-feedback').textContent, /只读/);
  engine.value = 'dsh';
  await engine.listeners.change();
  assert.equal(limit.value, '112000');
  await ui.teardown();
});

test('项目最大输出 Token 保留两种引擎的草稿，留空恢复继承', async () => {
  const workspace = 'D:\\演示';
  const global = { ...panelData('opencode_switch'), engine: 'opencode',
    dshMaxOutputTokens: 128000, opencodeMaxOutputTokens: 64000 };
  let saved = { paused: false, model: null, outputDirectory: null };
  const ui = card((name, args) => {
    if (name === 'opencode_switch') return global;
    if (name !== 'opencode_project') return panelData(name);
    if (args.action === 'list') return { projects: [{ workspace }] };
    if (args.action === 'save') saved = args.overrides;
    return { workspace, global, overrides: saved, effective: { enabled: true } };
  });
  await ui.open(panelResult);
  await ui.click('scope-project');
  const list = ui.element('project-list');
  list.value = workspace;
  await list.listeners.change();
  await flush();
  const input = ui.element('project-output-tokens');
  const engine = ui.element('project-engine');
  assert.equal(input.placeholder, '64000');
  input.value = '32000';
  input.listeners.input();
  engine.value = 'dsh';
  engine.listeners.change();
  assert.equal(input.value, '');
  assert.equal(input.placeholder, '128000');
  input.value = '77000';
  input.listeners.input();
  await ui.click('project-save');
  assert.equal(saved.opencodeMaxOutputTokens, 32000);
  assert.equal(saved.dshMaxOutputTokens, 77000);
  input.value = '';
  input.listeners.input();
  await ui.click('project-save');
  assert.equal(saved.dshMaxOutputTokens, null);
  assert.equal(saved.opencodeMaxOutputTokens, 32000);
  await ui.teardown();
});

test('仅可见侧栏设置触发一次后台更新检查，不阻塞现有设置、轮询和任务卡', async () => {
  const calls = [];
  let finish;
  const ui = card((name, args) => {
    if (name === 'opencode_update') {
      calls.push({ ...args });
      return new Promise(resolve => { finish = resolve; });
    }
    if (name === 'opencode_job_status') return done;
    if (name === 'opencode_tasks') return { items: [], limit: 1 };
    return panelData(name);
  });
  await ui.open();
  assert.equal(ui.element('last').dataset.state, 'done');
  assert.equal(calls.length, 0);
  await ui.hide(true);
  await ui.open(panelResult);
  assert.equal(calls.length, 0);
  await ui.click('nav-tasks');
  await ui.hide(false);
  assert.equal(calls.length, 0);
  await ui.click('nav-settings');
  await ui.tick();
  await ui.hide(true);
  await ui.hide(false);
  await ui.open(panelResult);
  assert.equal(ui.element('execution-model').disabled, false);
  assert.equal(ui.element('update-panel').hidden, true);
  assert.equal(ui.element('plugin-version').dataset.update, 'false');
  assert.deepEqual(calls, [{ panel: 'demo', action: 'auto' }]);
  await ui.open();
  finish({ ...panelData('opencode_update'), available: { version: '5.0.0', notes: 'stale' } });
  await flush();
  assert.equal(ui.element('plugin-version').dataset.update, 'false');
  assert.equal(ui.element('update-badge').hidden, true);
  assert.equal(ui.element('last').dataset.state, 'done');
  assert.equal(calls.length, 1);
  await ui.teardown();
});

test('版本按钮手动检查，切换语言保留确认，切页取消授权，全程不向模型发送更新信息', async () => {
  const calls = [];
  const sent = [];
  const ui = card((name, args) => {
    if (name === 'opencode_switch') return { ...panelData(name), language: args.language ?? 'zh-CN', pluginVersion: '4.4.0-rc.1' };
    if (name === 'opencode_tasks') return { items: [], limit: 1 };
    if (name !== 'opencode_update') return panelData(name);
    calls.push({ ...args });
    return { ...panelData(name), available: { version: '4.4.0', notes: 'Fixes' } };
  }, { message: (content) => sent.push(content) });
  await ui.open(panelResult);
  const button = ui.element('plugin-version');
  assert.equal(ui.element('plugin-current').textContent, 'v4.4.0-rc.1');
  assert.equal(ui.element('update-badge').textContent, '↑ v4.4.0');
  assert.equal(button.dataset.update, 'true');
  await ui.click('plugin-version');
  await ui.click('update-install');
  const language = ui.element('ui-language');
  language.value = 'en';
  await language.listeners.change();
  assert.match(ui.element('update-prompt').textContent, /Install v4\.4\.0.*backed up/);
  await ui.click('nav-tasks');
  assert.equal(ui.element('update-panel').hidden, true);
  await ui.click('update-confirm');
  await ui.click('nav-settings');
  await ui.click('plugin-version');
  assert.equal(ui.element('update-confirmation').hidden, true);
  assert.deepEqual(calls, ['auto', 'check', 'check'].map(action => ({ panel: 'demo', action })));
  assert.deepEqual(sent, []);
  await ui.teardown();
});

test('切换界面语言只写入语言，复用已有模型和清理策略，保存失败或旧服务忽略写入时回退', async () => {
  for (const engine of ['opencode', 'dsh']) {
    const requests = [];
    let language = 'zh-CN';
    let failure;
    const ui = card((name, args) => {
      requests.push({ name, ...args });
      if (name !== 'opencode_switch') return panelData(name);
      if (args.language) {
        if (failure === 'rejected') throw new Error('read-only');
        if (failure !== 'ignored') language = args.language;
      }
      return { ...panelData(name), engine, language, dshEffort: 'max', dshTeam: true };
    });
    await ui.open(panelResult);
    const select = ui.element('ui-language');
    assert.equal(select.value, 'zh-CN');
    assert.deepEqual(requests.filter(({ name }) => name === 'opencode_list_models'),
      [{ name: 'opencode_list_models', panel: 'demo', ...(engine === 'dsh' && { engine }) }]);
    async function change(value) {
      requests.length = 0;
      select.value = value;
      const pending = select.listeners.change();
      assert.equal(select.disabled, true);
      await pending;
      await flush();
      assert.equal(select.disabled, false);
      assert.deepEqual(requests, [{ name: 'opencode_switch', panel: 'demo', language: value }]);
      assert.equal(ui.element('execution-engine').value, engine);
      assert.equal(ui.element('execution-dsh-effort').value, 'max');
      if (engine === 'opencode') assert.equal(ui.element('execution-model').value, 'fake/a');
    }
    await change('en');
    assert.equal(select.value, 'en');
    assert.equal(ui.element('engine-tip-title').textContent, engine === 'opencode' ? 'Everyday development' : 'Split up the work');
    assert.equal(ui.element('status-title').textContent, 'Latest task');
    assert.match(ui.element('retention-feedback').textContent, /daily/);
    assert.equal(ui.element('run-check').textContent, 'Run check');
    for (failure of ['rejected', 'ignored']) {
      await change('zh-CN');
      assert.equal(select.value, 'en');
      assert.equal(ui.element('status-title').textContent, 'Latest task');
      assert.match(ui.element('switch-feedback').textContent, /Could not save language/);
    }
    failure = undefined;
    await change('zh-CN');
    assert.equal(select.value, 'zh-CN');
    assert.equal(ui.element('switch-feedback').hidden, true);
    assert.equal(ui.element('status-title').textContent, '最近一次执行');
    assert.equal(ui.element('run-check').textContent, '运行自检');
    assert.equal(ui.timers.size, 1);
    await ui.teardown();
  }
});

function control(root, label) {
  const flatten = (el) => [el, ...(el.items ?? []).flatMap(flatten)];
  const action = flatten(root).find((el) => el.textContent === label && el.listeners?.click);
  assert.ok(action, label);
  return action.listeners.click;
}

const fault = {
  title: '产物目录', status: 'error', message: '目录不存在',
  repair: { label: '创建目录', detail: '只创建指定的产物目录。', token: 'ticket' },
};

const aiFault = {
  ...fault, title: 'DeepSeek Harness CLI', message: 'LOCAL-DIAGNOSTIC',
  aiRepair: { token: 'private-panel-id', preview: '脱敏请求\n只诊断当前引擎。', detail: '仅恢复 D:\\LOCAL-DETAIL\\dsh.cmd' },
};
const repairId = '0092fe7b-877a-41a6-9231-83876aebf071';
const aiText = repairRequest(aiFault.aiRepair.preview, repairId);
function aiField(root) {
  return root.className === 'ai-preview' ? root : root.items?.map(aiField).find(Boolean);
}

async function repairCard({ checks = [aiFault], prepare, message, clipboard, workspace = '' } = {}) {
  const calls = [];
  const ui = card((name, args, options) => {
    if (name === 'opencode_project') return { projects: [] };
    if (name === 'opencode_self_check') return { checkedAt: Date.now(), engine: 'dsh', checks };
    if (name === 'opencode_prepare_ai_repair') {
      calls.push({ ...args, timeout: options?.timeout });
      return prepare ? prepare() : { text: aiText };
    }
    return panelData(name);
  }, { message, clipboard });
  await ui.open(panelResult);
  await ui.click('nav-diagnostics');
  ui.element('check-workspace').value = workspace;
  await ui.click('run-check');
  const list = ui.element('check-list');
  const open = () => control(list, message ? 'AI 修复' : '复制修复请求')();
  return { ui, calls, list, note: ui.element('check-feedback'), open };
}

test('凭据管理说明单独计数，只有真实异常才显示凭据排查建议', async () => {
  const info = { ...aiFault, id: 'credential', title: 'Harness 模型凭据', status: 'info', guide: '说明正文' };
  const checks = [...Array.from({ length: 5 }, () => ({ title: '常规检查', status: 'ok' })), info];
  const { ui, list, note, calls } = await repairCard({ checks, message() { assert.fail('未确认发送'); } });
  assert.match(note.textContent, /5 \/ 5 项通过 · 1 项提示/);
  assert.equal(note.dataset.level, 'info');
  assert.match(textOf(list), /提示.*查看说明.*说明正文/);
  assert.doesNotMatch(textOf(list), /解决步骤|AI 修复|排查建议|复制修复请求|创建目录/);
  checks.push({ ...info, status: 'warning' });
  await ui.click('run-check');
  assert.match(note.textContent, /5 \/ 6 项通过 · 1 项提示/);
  assert.equal(note.dataset.level, 'warning');
  assert.doesNotMatch(textOf(list), /AI 修复|排查建议|复制修复请求|创建目录/);
  checks.push({ id: 'credential', title: 'Harness 模型凭据', status: 'error', message: '凭据为空',
    aiRepair: { token: 'only-advice', preview: '请提供排查步骤' } });
  await ui.click('run-check');
  assert.match(note.textContent, /5 \/ 7 项通过 · 1 项提示/);
  await control(list, 'AI 排查建议')();
  assert.equal(aiField(list).value, '请提供排查步骤');
  assert.doesNotMatch(textOf(list), /一次性授权|确认修复/);
  assert.equal(calls.length, 0);
  await ui.teardown();
});

test('AI 修复只面向可处理的异常和警告，先预览并确认，连续点击只准备和发送一次', async () => {
  const sent = [];
  let finish;
  const { ui, calls, list, note, open } = await repairCard({
    workspace: ' D:\\PRIVATE-PROJECT ',
    checks: [{ ...aiFault, status: 'ok' }, { ...aiFault, status: 'stale' }, { ...fault, aiRepair: { token: 'missing' } },
      { ...aiFault, aiRepair: { ...aiFault.aiRepair, token: '' } }, aiFault],
    message(payload, options) {
      sent.push({ payload, timeout: options.timeout });
      return new Promise((resolve) => { finish = resolve; });
    },
  });
  assert.equal(list.items.filter((row) => textOf(row).includes('AI 修复')).length, 1);
  assert.equal(sent.length, 0);
  assert.ok(control(list.items.at(-1), '创建目录'));
  await open();
  assert.equal(aiField(list).readOnly, true);
  assert.equal(aiField(list).value, aiFault.aiRepair.preview);
  assert.match(textOf(list), /当前 Antigravity 会话.*模型用量.*仅本机显示.*LOCAL-DETAIL.*一次性授权/);
  const stale = control(list, '发送给 Antigravity');
  await control(list, '取消')();
  await open();
  await stale();
  assert.equal(calls.length, 0);
  assert.equal(sent.length, 0);
  const confirm = control(list, '发送给 Antigravity');
  const pending = confirm();
  await confirm();
  await ui.click('run-check');
  await flush();
  assert.equal(ui.element('run-check').disabled, true);
  assert.deepEqual(calls, [{ panel: 'demo', workspace: 'D:\\PRIVATE-PROJECT', token: aiFault.aiRepair.token, confirm: true, timeout: 15_000 }]);
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [{ payload: { role: 'user', content: [{ type: 'text', text: aiText }] }, timeout: 15_000 }]);
  assert.doesNotMatch(JSON.stringify(sent), /PRIVATE|LOCAL|private-panel-id/);
  finish({});
  await pending;
  await confirm();
  assert.equal(sent.length, 1);
  assert.match(note.textContent, /已发送.*尚未确认修复结果.*提前复检/);
  assert.notEqual(note.dataset.level, 'ok');
  assert.equal(list.items.length, 0);
  assert.equal(ui.element('run-check').disabled, false);
  await ui.teardown();
});

test('无本机授权的警告只发所预览的文本，过期、追加意外内容或切页后不发送', async () => {
  const warning = { status: 'warning', title: '警告', aiRepair: { token: 'safe', preview: '仅询问设置步骤' } };
  const sent = [];
  let finish;
  const { ui, calls, list, note, open } = await repairCard({
    checks: [warning],
    prepare() {
      if (calls.length === 1) throw new Error('EXPIRED-PRIVATE');
      if (calls.length === 2) return { text: warning.aiRepair.preview + ' EXTRA-PRIVATE' };
      if (calls.length === 3) return new Promise((resolve) => { finish = resolve; });
      return { text: warning.aiRepair.preview };
    },
    message(payload) { sent.push(payload.content[0].text); return { isError: false }; },
  });
  await open();
  assert.doesNotMatch(textOf(list), /一次性授权/);
  const stale = control(list, '发送给 Antigravity');
  ui.element('check-workspace').listeners.input();
  await stale();
  assert.equal(calls.length, 0);
  async function begin() {
    await ui.click('run-check');
    await control(list, 'AI 修复')();
    return control(list, '发送给 Antigravity');
  }
  for (let i = 0; i < 2; i++) {
    await (await begin())();
    assert.match(note.textContent, /未发送/);
    assert.doesNotMatch(note.textContent, /PRIVATE/);
  }
  const pending = (await begin())();
  await ui.click('nav-settings');
  finish({ text: warning.aiRepair.preview });
  await pending;
  assert.equal(sent.length, 0);
  await ui.click('nav-diagnostics');
  await (await begin())();
  assert.ok(calls.every((call) => !Object.hasOwn(call, 'workspace')));
  assert.deepEqual(sent, [warning.aiRepair.preview]);
  assert.doesNotMatch(note.textContent, /授权/);
  await ui.teardown();
});

test('授权操作只接受对应预览和一次性编号，拒绝缺少编号或混入本机详情的响应', async () => {
  for (const text of [aiFault.aiRepair.preview, aiText + '\n' + aiFault.aiRepair.detail]) {
    let sent = 0;
    const { ui, list, note, open } = await repairCard({
      prepare: () => ({ text }),
      message() { sent++; return {}; },
    });
    await open();
    await control(list, '发送给 Antigravity')();
    assert.match(note.textContent, /未发送/);
    assert.doesNotMatch(note.textContent + textOf(list), /LOCAL|0092fe7b/);
    assert.equal(sent, 0);
    await ui.teardown();
  }
});

test('宿主不支持聊天时直接复制脱敏请求，未点击、重复点击及旧请求不写剪贴板', async () => {
  const copies = [];
  const { ui, calls, list } = await repairCard({ clipboard: { writeText: text => copies.push(text) } });
  assert.match(textOf(list), /复制修复请求/);
  assert.doesNotMatch(textOf(list), /AI 修复|发送给 Antigravity/);
  const copy = control(list, '复制修复请求');
  assert.deepEqual(copies, []);
  await copy();
  await copy();
  assert.match(textOf(list), /已复制脱敏请求，尚未发送/);
  assert.doesNotMatch(textOf(list), /LOCAL-DETAIL|0092fe7b/);
  await control(list, '关闭')();
  ui.element('check-workspace').listeners.input();
  await copy();
  assert.deepEqual(copies, [aiFault.aiRepair.preview]);
  assert.equal(calls.length, 0);
  await ui.teardown();
});

test('宿主不支持聊天时不申请授权，剪贴板受限时可以手动选中脱敏请求', async () => {
  const { ui, calls, list, open } = await repairCard();
  await open();
  assert.match(textOf(list), /已选中，请按 Ctrl\+C/);
  assert.doesNotMatch(textOf(list), /发送给 Antigravity|LOCAL-DETAIL/);
  assert.equal(aiField(list).selected, true);
  assert.equal(aiField(list).value, aiFault.aiRepair.preview);
  await control(list, '关闭')();
  assert.equal(calls.length, 0);
  assert.ok(control(list, '创建目录'));
  await ui.teardown();
});

test('宿主拒绝或超时后不自动重发，手动复制始终排除本地详情和授权编号', async () => {
  for (const refused of [true, false]) {
    let sent = 0;
    const copies = [];
    const { ui, calls, list, note, open } = await repairCard({
      message() {
        sent++;
        if (refused) return { isError: true };
        throw new Error('TIMEOUT-PRIVATE ' + repairId);
      },
      clipboard: { writeText: (text) => copies.push(text) },
    });
    await open();
    const confirm = control(list, '发送给 Antigravity');
    await confirm();
    await confirm();
    assert.match(note.textContent, refused ? /拒绝.*不会自动/ : /先核对会话.*不会自动/);
    assert.doesNotMatch(note.textContent + textOf(list), /TIMEOUT|LOCAL|0092fe7b/);
    await control(list, '复制请求')();
    assert.deepEqual(copies, [aiFault.aiRepair.preview]);
    assert.equal(sent, 1);
    assert.equal(calls.length, 1);
    assert.equal(ui.timers.size, 0);
    await ui.teardown();
  }
});

test('项目修复须明确确认，取消和重复点击不会发起请求，直接显示服务端复检', async () => {
  const requests = [];
  let finish;
  const ui = card((name, args, options) => {
    if (name === 'opencode_project') return { projects: [] };
    if (name === 'opencode_self_check') {
      requests.push(args);
      return { checkedAt: Date.now(), engine: 'dsh', project: { workspace: 'D:\\标准化目录' }, checks: [fault] };
    }
    if (name === 'opencode_repair') {
      requests.push({ ...args, timeout: options.timeout });
      return new Promise((resolve) => { finish = resolve; });
    }
    return panelData(name);
  });
  await ui.open(panelResult);
  await ui.click('nav-diagnostics');
  const input = ui.element('check-workspace');
  input.value = ' D:\\原路径 ';
  const list = ui.element('check-list');
  await ui.click('run-check');
  assert.match(ui.element('check-feedback').textContent, /DeepSeek Harness/);
  assert.doesNotMatch(textOf(list), /只创建指定|ticket/);
  control(list, '创建目录')();
  assert.match(textOf(list), /只创建指定/);
  const cancelled = control(list, '确认修复');
  control(list, '取消')();
  control(list, '创建目录')();
  await cancelled();
  assert.equal(requests.length, 1);
  const confirm = control(list, '确认修复');
  const pending = confirm();
  assert.equal(input.disabled, true);
  assert.equal(ui.element('run-check').disabled, true);
  await confirm();
  await ui.click('run-check');
  finish({ ok: true, message: '修复完成', report: {
    checkedAt: Date.now(), engine: 'dsh', checks: [{ ...fault, status: 'ok', message: '已可用' }],
  } });
  await pending;
  assert.deepEqual(JSON.parse(JSON.stringify(requests)), [
    { panel: 'demo', workspace: 'D:\\原路径' },
    { panel: 'demo', workspace: 'D:\\原路径', token: 'ticket', confirm: true, timeout: 660_000 },
  ]);
  assert.equal(input.disabled, false);
  assert.equal(ui.element('run-check').disabled, false);
  assert.match(ui.element('check-feedback').textContent, /1 \/ 1 项通过/);
  assert.equal(ui.element('repair-feedback').textContent, '修复完成');
  assert.match(textOf(list), /已可用/);
  assert.doesNotMatch(textOf(list), /创建目录/);
  await ui.teardown();
});

test('更改范围、离开自检、复查时作废待确认操作，过期和通信失败必须重新检查', async () => {
  const repairs = [];
  let finish;
  const ui = card((name, args) => {
    if (name === 'opencode_switch') throw new Error('配置损坏');
    if (name === 'opencode_project') throw new Error('列表不可用');
    if (name === 'opencode_self_check') return { checkedAt: Date.now(), checks: [fault] };
    if (name === 'opencode_repair') {
      repairs.push(args);
      if (repairs.length === 1) return { ok: false, message: '修复令牌已过期' };
      if (repairs.length === 2) throw new Error('连接异常');
      return new Promise((resolve) => { finish = resolve; });
    }
    return panelData(name);
  });
  await ui.open(panelResult);
  await ui.click('nav-diagnostics');
  const list = ui.element('check-list');
  const input = ui.element('check-workspace');
  async function start() {
    await ui.click('run-check');
    assert.match(ui.element('check-feedback').textContent, /引擎未确定/);
    control(list, '创建目录')();
    return control(list, '确认修复');
  }
  const stale = await start();
  input.value = 'D:\\其他目录';
  input.listeners.input();
  input.value = '';
  input.listeners.input();
  await stale();
  const previous = await start();
  await ui.click('nav-settings');
  await ui.click('nav-diagnostics');
  await previous();
  const superseded = await start();
  const confirm = await start();
  await superseded();
  assert.equal(repairs.length, 0);
  await confirm();
  assert.equal('workspace' in repairs[0], false);
  assert.match(ui.element('repair-feedback').textContent, /已过期/);
  assert.match(ui.element('check-feedback').textContent, /重新检查/);
  assert.equal(list.items.length, 0);
  await (await start())();
  assert.match(ui.element('check-feedback').textContent, /连接异常/);
  assert.equal(ui.element('run-check').disabled, false);
  const pending = (await start())();
  await ui.click('nav-settings');
  await ui.click('nav-diagnostics');
  assert.equal(ui.element('run-check').disabled, true);
  finish({ ok: true, message: '上次成功', report: { checkedAt: Date.now(), checks: [fault] } });
  await pending;
  assert.equal(ui.element('run-check').disabled, false);
  assert.equal(ui.element('repair-feedback').textContent, '上次成功');
  assert.match(textOf(list), /目录不存在/);
  assert.equal(ui.element('repair-progress').hidden, true);
  assert.equal(ui.timers.size, 0);
  await ui.teardown();
});

test('本地修复显示真实阶段和已用时间，切换标签保留范围，隐藏期间完成仍显示复检结果', async () => {
  let now = 0, finish, stage = 'installing', repairs = 0;
  const reads = [];
  const ui = card((name, args) => {
    if (name === 'opencode_switch') return { ...panelData(name), language: args.language || 'zh-CN' };
    if (name === 'opencode_self_check') return { checkedAt: now, checks: [{ ...fault,
      repair: { ...fault.repair, label: '安装 DeepSeek Harness CLI' },
    }] };
    if (name === 'opencode_repair') {
      repairs++;
      return new Promise(resolve => { finish = resolve; });
    }
    if (name === 'opencode_repair_status') {
      reads.push({ ...args });
      if (stage === 'error') throw new Error('private error');
      return { stage };
    }
    return panelData(name);
  }, { Date: class extends Date { static now() { return now; } } });
  await ui.open(panelResult);
  await ui.click('nav-diagnostics');
  ui.element('check-workspace').value = 'D:/project';
  await ui.click('run-check');
  const list = ui.element('check-list');
  control(list, '安装 DeepSeek Harness CLI')();
  const pending = control(list, '确认修复')();
  assert.equal(ui.element('repair-progress').hidden, false);
  assert.equal(ui.element('repair-action').textContent, '安装 DeepSeek Harness CLI');
  assert.equal(ui.element('run-check').textContent, '修复中…');
  assert.match(ui.element('repair-stage').textContent, /准备/);
  assert.match(ui.element('repair-elapsed').textContent, /已用 0 秒/);
  await ui.tickAt(500);
  assert.deepEqual(reads, [{ panel: 'demo', token: 'ticket' }]);
  assert.match(ui.element('repair-stage').textContent, /npm.*下载/);
  assert.match(ui.element('repair-hint').textContent, /几分钟/);
  now += 65_000;
  await ui.tickAt(1000);
  assert.match(ui.element('repair-elapsed').textContent, /已用 1 分 5 秒/);
  stage = 'error';
  await ui.tickAt(2500);
  assert.match(ui.element('repair-stage').textContent, /暂时无法获取进度/);
  assert.doesNotMatch(ui.element('repair-stage').textContent, /private/);
  assert.equal(ui.element('run-check').disabled, true);
  await ui.click('nav-settings');
  assert.ok([...ui.timers.values()].every(timer => ![1000, 10_000].includes(timer.ms)));
  now += 60_000;
  stage = 'verifying';
  await ui.click('nav-diagnostics');
  assert.equal(ui.element('check-workspace').value, 'D:/project');
  assert.match(ui.element('repair-stage').textContent, /验证/);
  assert.match(ui.element('repair-elapsed').textContent, /2 分 5 秒/);
  assert.doesNotMatch(ui.element('check-feedback').textContent, /上次操作/);
  stage = 'rechecking';
  await ui.tickAt(2500);
  assert.match(ui.element('repair-stage').textContent, /自动复检/);
  await ui.click('nav-settings');
  const language = ui.element('ui-language');
  language.value = 'en';
  await language.listeners.change();
  assert.equal(ui.element('run-check').textContent, 'Repairing…');
  assert.match(ui.element('repair-stage').textContent, /Rechecking/);
  finish({ ok: true, message: '修复完成', report: {
    checkedAt: now, checks: [{ ...fault, status: 'ok', message: '验证通过' }],
  } });
  await pending;
  language.value = 'zh-CN';
  await language.listeners.change();
  await ui.click('nav-diagnostics');
  assert.equal(repairs, 1);
  assert.equal(ui.element('run-check').textContent, '重新检查');
  assert.equal(ui.element('repair-feedback').textContent, '修复完成');
  assert.match(textOf(list), /验证通过/);
  assert.equal(ui.element('repair-progress').hidden, true);
  assert.equal(ui.element('run-check').disabled, false);
  assert.equal(ui.timers.size, 0);
  await ui.teardown();
});

test('修复状态读取不重叠，连接迟到或面板销毁后不再刷新', async () => {
  for (const reset of [false, true]) {
    let finish, respond, reads = 0;
    const ui = card((name) => {
      if (name === 'opencode_switch') return { ...panelData(name), language: 'en' };
      if (name === 'opencode_self_check') return { checkedAt: Date.now(), checks: [{ ...fault,
        repair: { ...fault.repair, label: 'Restore OpenCode path' },
      }] };
      if (name === 'opencode_repair') return new Promise(resolve => { finish = resolve; });
      if (name === 'opencode_repair_status') {
        reads++;
        return new Promise(resolve => { respond = resolve; });
      }
      return panelData(name);
    });
    await ui.open(panelResult);
    await ui.click('nav-diagnostics');
    await ui.click('run-check');
    const list = ui.element('check-list');
    control(list, 'Restore OpenCode path')();
    const pending = control(list, 'Confirm repair')();
    assert.match(ui.element('repair-stage').textContent, /Preparing/);
    const reading = ui.tickAt(500);
    await ui.hide(true);
    assert.equal(ui.timers.size, 0);
    await ui.hide(false);
    await ui.click('nav-settings');
    await ui.click('nav-diagnostics');
    assert.equal(reads, 1);
    if (reset) await ui.teardown();
    finish({ ok: false, message: 'Restore failed' });
    await pending;
    respond({ stage: 'restoring' });
    await reading;
    assert.equal(ui.element('repair-progress').hidden, true);
    assert.equal(ui.element('repair-feedback').textContent, reset ? '' : 'Restore failed');
    assert.equal(ui.timers.size, 0);
    await ui.teardown();
  }
});

test('解决步骤和配置帮助只在点击后打开固定官方链接，宿主拒绝时可手动访问', async () => {
  const urls = [];
  const ui = card((name) => {
    if (name === 'opencode_project') return { projects: [] };
    if (name === 'opencode_self_check') return { checkedAt: Date.now(), checks: [
      { status: 'warning', guide: '配置供应商。', link: { ...helpLinks.providers, label: '不可信标签' } },
      { status: 'error', link: { url: helpLinks.providers.url + '?a=1', label: '其他链接' } },
    ] };
    return panelData(name);
  }, { openLink({ url }) { urls.push(url); return { isError: urls.length === 1 }; } });
  await ui.open(panelResult);
  await ui.click('nav-diagnostics');
  await ui.click('run-check');
  const list = ui.element('check-list');
  assert.match(textOf(list), /解决步骤.*配置供应商/);
  assert.doesNotMatch(textOf(list), /不可信标签|其他链接/);
  assert.equal(urls.length, 0);
  await control(list, helpLinks.providers.label)();
  assert.ok(textOf(list).includes(helpLinks.providers.url));
  const help = ui.element('check-help');
  const guides = ui.element('check-guides');
  assert.equal(guides.childElementCount, 0);
  help.open = true;
  help.listeners.toggle();
  help.listeners.toggle();
  assert.equal(guides.childElementCount, 5);
  await control(guides, helpLinks.harness.label)();
  await control(guides, helpLinks.claude.label)();
  assert.deepEqual(urls, [helpLinks.providers.url, helpLinks.harness.url, helpLinks.claude.url]);
  await ui.teardown();
});

test('自检引导到对应范围刷新模型或调整目录，保留当前项目未保存的设置', async () => {
  const workspace = 'D:\\项目';
  const refreshed = [];
  const ui = card((name, args) => {
    if (name === 'opencode_self_check') return { checkedAt: Date.now(), checks:
      ['workspace', 'models', 'output'].map((navigate) => ({ status: 'warning', navigate })) };
    if (name === 'opencode_list_models' && args.refresh) refreshed.push(args.workspace);
    if (name === 'opencode_project') return args.action === 'list' ? { projects: [{ workspace }] } : {
      workspace: args.workspace, global: panelData('opencode_switch'), effective: { enabled: true },
      overrides: { model: null, paused: false, outputDirectory: null },
    };
    return panelData(name);
  });
  await ui.open(panelResult);
  const input = ui.element('check-workspace');
  async function follow(action, target) {
    await ui.click('nav-diagnostics');
    await ui.click('run-check');
    await control(ui.element('check-list'), action)();
    assert.equal(ui.element(target).focused, true, target);
  }
  await follow('更改工作目录', 'check-workspace');
  assert.equal(input.selected, true);
  await follow('刷新并选择模型', 'execution-model');
  await follow('调整产物目录', 'output-directory');
  assert.equal(ui.element('output-options').open, true);
  input.value = workspace;
  await follow('刷新并选择模型', 'project-model');
  assert.equal(ui.element('project-path').value, workspace);
  ui.element('project-paused').checked = true;
  await follow('调整产物目录', 'project-inherit');
  assert.equal(ui.element('project-paused').checked, true);
  assert.deepEqual(refreshed, [undefined, workspace]);
  await ui.teardown();
});

const harnessCatalog = {
  models: ['primary/flash', 'alternate/group/flash'],
  names: { 'primary/flash': 'Flash', 'alternate/group/flash': 'Flash' },
  defaultModel: 'primary/flash',
};

test('Harness 全局模型区分同名供应商，保存完整 ID 或恢复默认，失败和旧服务忽略写入时回滚', async () => {
  const requests = [];
  let failure;
  const state = { ...panelData('opencode_switch'), engine: 'dsh', dshEffort: 'max', dshTeam: true };
  const ui = card((name, args) => {
    requests.push({ name, ...args });
    if (name === 'opencode_list_models') return harnessCatalog;
    if (name !== 'opencode_switch') return panelData(name);
    if (failure === 'error') throw new Error('只读');
    if (!failure && 'dshModel' in args) state.dshModel = args.dshModel;
    return state;
  });
  await ui.open(panelResult);
  const model = ui.element('execution-dsh-model');
  const info = ui.element('execution-dsh-model-info');
  const refresh = ui.element('execution-dsh-refresh');
  assert.deepEqual(requests.filter(item => item.name === 'opencode_list_models'),
    [{ name: 'opencode_list_models', panel: 'demo', engine: 'dsh' }]);
  assert.deepEqual(model.items.map(item => item.label), ['跟随 Harness · Flash · primary/flash',
    'Flash · primary/flash', 'Flash · alternate/group/flash']);
  assert.equal(model.value, '');
  assert.equal(info.items[0], '跟随 Harness · Flash');
  async function select(value) {
    requests.length = 0;
    model.value = value;
    const writing = model.listeners.change();
    assert.ok(model.disabled && refresh.disabled && ui.element('execution-dsh-effort').disabled);
    await writing;
    assert.deepEqual(requests, [{ name: 'opencode_switch', panel: 'demo', dshModel: value || null }]);
    assert.ok(!model.disabled && !refresh.disabled);
    assert.equal(ui.element('execution-model').value, 'fake/a');
    assert.equal(ui.element('execution-dsh-effort').value, 'max');
    assert.equal(ui.element('execution-dsh-team').checked, true);
  }
  await select('alternate/group/flash');
  assert.equal(info.items[0], 'Flash');
  assert.equal(info.items[1].items[0].textContent, 'alternate');
  assert.equal(info.items[1].items[1], '/group/flash');
  for (failure of ['error', 'ignored']) {
    await select('primary/flash');
    assert.equal(model.value, 'alternate/group/flash');
    assert.equal(model.title, 'Flash · alternate/group/flash');
    assert.match(ui.element('engine-feedback').textContent, /未保存/);
  }
  failure = undefined;
  await select('');
  assert.equal(state.dshModel, null);
  assert.equal(ui.element('engine-feedback').hidden, true);
  await ui.teardown();
});

test('Harness 保留失效模型，重试读取失败保留原列表，刷新去重且不触发写入，切走后迟到的响应不解锁', async () => {
  const requests = [];
  const state = { ...panelData('opencode_switch'), engine: 'dsh', dshModel: 'old/preview' };
  let complete;
  const ui = card((name, args) => {
    if (name === 'opencode_switch') {
      if (args.engine) state.engine = args.engine;
      if (args.language) state.language = args.language;
      if ('dshModel' in args) requests.push('unexpected save');
      return state;
    }
    if (name === 'opencode_list_models' && args.engine === 'dsh') {
      requests.push({ ...args });
      if (!args.refresh) return harnessCatalog;
      return new Promise(resolve => { complete = resolve; });
    }
    return panelData(name);
  });
  await ui.open(panelResult);
  const model = ui.element('execution-dsh-model');
  const note = ui.element('execution-dsh-feedback');
  const refresh = ui.element('execution-dsh-refresh');
  assert.equal(model.value, 'old/preview');
  assert.equal(model.items.at(-1).value, 'old/preview');
  assert.match(note.textContent, /未列出/);
  assert.equal(note.dataset.level, 'warning');
  await ui.tick();
  const language = ui.element('ui-language');
  language.value = 'en';
  await language.listeners.change();
  assert.match(note.textContent, /unavailable/);
  assert.match(model.items[0].label, /Harness default/);
  const retry = refresh.listeners.click();
  assert.ok(model.disabled && refresh.disabled);
  assert.equal(refresh['aria-busy'], 'true');
  await ui.click('execution-dsh-refresh');
  complete({ models: [42] });
  await retry;
  assert.equal(note.dataset.level, 'error');
  assert.match(note.textContent, /Could not load/);
  assert.equal(model.value, 'old/preview');
  assert.equal(model.items.length, 4);
  const next = refresh.listeners.click();
  const engine = ui.element('execution-engine');
  engine.value = 'opencode';
  await engine.listeners.change();
  complete({ models: ['old/preview'] });
  await next;
  assert.ok(model.disabled && refresh.disabled);
  assert.equal(note.hidden, true);
  assert.equal(model.value, 'old/preview');
  assert.deepEqual(requests, [{ panel: 'demo', engine: 'dsh' },
    ...Array(2).fill({ panel: 'demo', engine: 'dsh', refresh: true })]);
  await ui.teardown();
});

test('Harness 全局与项目自检分别刷新并定位模型，保留未保存的项目选择', async () => {
  const reads = [];
  const global = { ...panelData('opencode_switch'), engine: 'dsh', dshModel: 'primary/flash' };
  const workspace = 'D:\\项目';
  const ui = card((name, args) => {
    if (name === 'opencode_switch') return global;
    if (name === 'opencode_self_check') return { checkedAt: 1, engine: 'dsh',
      checks: [{ status: 'error', navigate: 'models' }] };
    if (name === 'opencode_list_models') {
      reads.push({ ...args });
      return harnessCatalog;
    }
    if (name === 'opencode_project') return args.action === 'list' ? { projects: [{ workspace }] } : {
      workspace, global, effective: { enabled: true }, overrides: { model: null, paused: false, outputDirectory: null },
    };
    return panelData(name);
  });
  await ui.open(panelResult);
  for (const scope of ['execution', 'project', 'project']) {
    await ui.click('nav-diagnostics');
    if (scope === 'project') ui.element('check-workspace').value = workspace;
    await ui.click('run-check');
    await control(ui.element('check-list'), '刷新并选择模型')();
    const model = ui.element(scope + '-dsh-model');
    assert.equal(model.focused, true);
    if (scope === 'project' && reads.length === 3) {
      model.value = 'alternate/group/flash';
      model.listeners.change();
    }
  }
  assert.equal(ui.element('project-dsh-model').value, 'alternate/group/flash');
  assert.deepEqual(reads, [{ panel: 'demo', engine: 'dsh' }, { panel: 'demo', engine: 'dsh', refresh: true },
    ...Array(2).fill({ panel: 'demo', engine: 'dsh', refresh: true, workspace })]);
  await ui.teardown();
});

test('Harness 团队只有一个开关，独立保存，失败时还原，保存中锁定控件', async () => {
  const writes = [];
  const state = { ...panelData('opencode_switch'), engine: 'dsh', model: 'fake/a#high' };
  const reads = [];
  let reject = false;
  const ui = card((name, args) => {
    if (name === 'opencode_list_models') reads.push(args.engine);
    if (name !== 'opencode_switch') return panelData(name);
    const { panel, ...changes } = args;
    if (Object.keys(changes).length) writes.push(changes);
    if (reject) throw new Error('只读');
    Object.assign(state, changes);
    return state;
  });
  await ui.open(panelResult);
  const effort = ui.element('execution-dsh-effort');
  const team = ui.element('execution-dsh-team');
  const toggle = checked => {
    team.checked = checked;
    return team.listeners.change();
  };
  assert.doesNotMatch(template, /id="(?:execution|project)-dsh-team-(?:required|on|off)"/);
  assert.deepEqual(effort.items.map((item) => item.value), ['', 'off', 'low', 'high', 'max']);
  assert.equal(effort.value, '');
  assert.equal(team.checked, false);
  for (const value of ['off', 'low', 'high', 'max']) {
    effort.value = value;
    const saving = effort.listeners.change();
    assert.equal(effort.disabled, true);
    assert.equal(team.disabled, true);
    await saving;
    assert.equal(effort.disabled, false);
    assert.equal(state.dshEffort, value);
  }
  await toggle(true);
  assert.equal(team.checked, true);
  await toggle(false);
  assert.equal(team.checked, false);
  assert.equal(state.dshTeam, false);
  assert.equal(state.dshEffort, 'max');
  assert.equal(state.model, 'fake/a#high');
  assert.deepEqual(writes, [{ dshEffort: 'off' }, { dshEffort: 'low' }, { dshEffort: 'high' },
    { dshEffort: 'max' }, { dshTeam: true }, { dshTeam: false }]);
  reject = true;
  await toggle(true);
  assert.equal(team.checked, false);
  effort.value = 'low';
  await effort.listeners.change();
  assert.equal(effort.value, 'max');
  assert.match(ui.element('engine-feedback').textContent, /只读/);
  reject = false;
  await toggle(true);
  assert.equal(team.checked, true);
  effort.value = '';
  await effort.listeners.change();
  assert.equal(ui.element('engine-feedback').hidden, true);
  assert.deepEqual(writes.slice(-2), [{ dshTeam: true }, { dshEffort: null }]);
  assert.deepEqual(reads, ['dsh']);
  await ui.teardown();
});

test('Harness 项目逐项继承，未保存的选择不受轮询影响，保存失败还原，重置恢复当前全局值', async () => {
  const global = { engine: 'dsh', enabled: true, outputDirectory: '', dshModel: 'alternate/group/flash', dshEffort: 'high', dshTeam: true };
  const empty = { paused: false, engine: null, model: null, outputDirectory: null };
  let saved = empty;
  let ignoreWrite = false;
  const reads = [];
  const ui = card((name, args) => {
    if (name === 'opencode_switch') return global;
    if (name === 'opencode_list_models') {
      reads.push([args.engine, args.workspace]);
      return harnessCatalog;
    }
    if (name !== 'opencode_project') return panelData(name);
    if (args.action === 'list') return { projects: [] };
    if (args.action === 'save' && !ignoreWrite) saved = args.overrides;
    if (args.action === 'reset') saved = empty;
    return { workspace: args.workspace, saved: saved !== empty, global, overrides: saved, effective: { enabled: true } };
  });
  await ui.open(panelResult);
  await ui.click('scope-project');
  ui.element('project-path').value = 'D:\\项目';
  await ui.click('project-load');
  const model = ui.element('project-dsh-model');
  assert.equal(model.value, '');
  assert.equal(model.title, '继承全局模型 · Flash · alternate/group/flash');
  model.value = 'primary/flash';
  model.listeners.change();
  const effort = ui.element('project-dsh-effort');
  const inherit = ui.element('project-dsh-team-default');
  const team = ui.element('project-dsh-team');
  const current = ui.element('project-effective');
  assert.match(effort.items[0].textContent, /继承全局.*High/);
  assert.equal(inherit.hidden, true);
  assert.equal(team.checked, true);
  assert.match(current.textContent, /待保存.*primary\/flash.*High.*团队 开启/);
  team.checked = false;
  team.listeners.change();
  assert.equal(inherit.hidden, false);
  assert.match(current.textContent, /待保存.*团队 关闭/);
  const saving = ui.element('project-save').listeners.click();
  assert.equal(effort.disabled, true);
  assert.equal(model.disabled, true);
  assert.equal(inherit.disabled, true);
  await saving;
  assert.equal(saved.dshModel, 'primary/flash');
  assert.equal(saved.dshEffort, null);
  assert.equal(saved.dshTeam, false);
  global.dshEffort = 'low';
  await ui.tick();
  assert.match(current.textContent, /当前生效.*Low.*团队 关闭/);
  model.value = '';
  model.listeners.change();
  effort.value = 'max';
  effort.listeners.change();
  await ui.click('project-dsh-team-default');
  assert.equal(team.checked, true);
  global.dshTeam = false;
  global.dshModel = 'primary/flash';
  await ui.tick();
  assert.equal(model.value, '');
  assert.equal(model.title, '继承全局模型 · Flash · primary/flash');
  assert.equal(effort.value, 'max');
  assert.equal(inherit.hidden, true);
  assert.equal(team.checked, false);
  assert.match(current.textContent, /待保存.*Max.*团队 关闭/);
  await ui.click('project-save');
  assert.equal(saved.dshModel, null);
  assert.equal(saved.dshEffort, 'max');
  assert.equal(saved.dshTeam, null);
  ignoreWrite = true;
  model.value = 'alternate/group/flash';
  model.listeners.change();
  effort.value = 'off';
  effort.listeners.change();
  team.checked = true;
  team.listeners.change();
  await ui.click('project-save');
  assert.match(ui.element('project-note').textContent, /未保存/);
  assert.equal(model.value, '');
  assert.equal(effort.value, 'max');
  assert.equal(inherit.hidden, true);
  assert.equal(team.checked, false);
  await ui.click('project-reset');
  assert.equal(model.value, '');
  assert.equal(effort.value, '');
  assert.match(current.textContent, /当前生效.*Low.*团队 关闭/);
  assert.deepEqual(reads, [['dsh', undefined], ['dsh', ui.element('project-path').value]]);
  await ui.teardown();
});

test('Harness 读取项目模型时允许切换目录，忽略旧项目响应，刷新仅访问当前项目', async () => {
  const paths = ['D:\\旧项目', 'D:\\新项目'];
  const requests = [];
  let complete;
  const ui = card((name, args) => {
    if (name === 'opencode_list_models' && args.workspace) {
      requests.push({ ...args });
      if (args.workspace === paths[0]) return new Promise(resolve => { complete = resolve; });
      if (!args.refresh) throw new Error('configuration error');
      return harnessCatalog;
    }
    if (name !== 'opencode_project') return panelData(name);
    if (args.action === 'list') return { projects: [] };
    return { workspace: args.workspace, global: panelData('opencode_switch'), effective: { enabled: true },
      overrides: { engine: 'dsh', dshModel: 'alternate/group/flash', model: 'fake/b', outputDirectory: null } };
  });
  await ui.open(panelResult);
  await ui.click('scope-project');
  const input = ui.element('project-path');
  const model = ui.element('project-dsh-model');
  const feedback = ui.element('project-dsh-feedback');
  async function open(path) {
    input.value = path;
    input.listeners.input();
    await ui.click('project-load');
  }
  await open(paths[0]);
  assert.equal(model.disabled, true);
  assert.equal(input.disabled, false);
  await open(paths[1]);
  assert.equal(feedback.dataset.level, 'error');
  assert.equal(model.value, 'alternate/group/flash');
  assert.equal(model.disabled, false);
  await ui.click('project-dsh-refresh');
  complete({ models: ['old/model'] });
  await flush();
  assert.equal(feedback.hidden, true);
  assert.equal(model.title, 'Flash · alternate/group/flash');
  assert.deepEqual(model.items.map(item => item.value), ['', ...harnessCatalog.models]);
  assert.deepEqual(requests, [...paths.map(workspace => ({ engine: 'dsh', panel: 'demo', workspace })),
    { engine: 'dsh', panel: 'demo', workspace: paths[1], refresh: true }]);
  await ui.teardown();
});

test('Harness 使用自身设置，切换引擎保留 OpenCode 选择，保存失败回退，空闲轮询不读取模型', async () => {
  let engine = 'dsh';
  let canWrite = true;
  const reads = [];
  const writes = [];
  const ui = card((name, args) => {
    if (name === 'opencode_switch') {
      if (args.engine) {
        writes.push({ ...args });
        if (!canWrite) throw new Error('设置只读');
        engine = args.engine;
      }
      return { ...panelData(name), engine, model: 'fake/a#high', last: { ...done, engine: 'opencode' } };
    }
    if (name === 'opencode_list_models') {
      reads.push(args.engine);
      return { models: ['fake/a'], variants: { 'fake/a': ['high'] } };
    }
    return panelData(name);
  });
  await ui.open(panelResult);
  const select = ui.element('execution-engine');
  assert.equal(select.value, 'dsh');
  assert.equal(ui.element('execution-opencode').hidden, true);
  assert.equal(ui.element('execution-dsh-note').hidden, false);
  assert.equal(ui.element('refresh-models').disabled, true);
  assert.match(ui.element('status-title').textContent, /OpenCode/);
  await ui.tick();
  assert.deepEqual(reads, ['dsh']);
  select.value = 'opencode';
  await select.listeners.change();
  await flush();
  assert.equal(ui.element('execution-opencode').hidden, false);
  assert.equal(ui.element('execution-dsh-note').hidden, true);
  assert.equal(ui.element('execution-dsh-effort').disabled, true);
  assert.equal(ui.element('execution-dsh-team').disabled, true);
  assert.equal(ui.element('execution-model').value, 'fake/a');
  assert.equal(ui.element('execution-variant').value, 'high');
  assert.deepEqual(reads, ['dsh', undefined]);
  canWrite = false;
  select.value = 'dsh';
  await select.listeners.change();
  assert.equal(select.value, 'opencode');
  assert.equal(ui.element('execution-opencode').hidden, false);
  assert.match(ui.element('engine-feedback').textContent, /只读/);
  canWrite = true;
  select.value = 'dsh';
  await select.listeners.change();
  assert.equal(ui.element('engine-feedback').hidden, true);
  assert.equal(ui.element('execution-opencode').hidden, true);
  assert.equal(ui.element('execution-variant').disabled, true);
  assert.deepEqual(writes, ['opencode', 'dsh', 'dsh'].map((value) => ({ panel: 'demo', engine: value })));
  assert.deepEqual(reads, ['dsh', undefined]);
  await ui.teardown();
});

test('切换到 Harness 后迟到的模型列表不重新启用 OpenCode 控件', async () => {
  let finish;
  const ui = card((name, args) => {
    if (name === 'opencode_list_models' && !args.engine) return new Promise((resolve) => { finish = resolve; });
    if (name === 'opencode_switch') return { ...panelData(name), engine: args.engine ?? 'opencode' };
    return panelData(name);
  });
  await ui.open(panelResult);
  const engine = ui.element('execution-engine');
  assert.equal(engine.disabled, false);
  engine.value = 'dsh';
  await engine.listeners.change();
  finish({ models: ['fake/a'], variants: { 'fake/a': ['high'] } });
  await flush();
  assert.equal(ui.element('execution-opencode').hidden, true);
  assert.equal(ui.element('execution-model').disabled, true);
  assert.equal(ui.element('execution-variant').disabled, true);
  await ui.teardown();
});

test('项目可独立切换引擎及恢复继承，保存 Harness 时保留原项目模型，只在需要时读取列表', async () => {
  let globalEngine = 'dsh';
  let saved = { paused: false, model: 'fake/b#max', outputDirectory: null };
  const reads = [];
  const ui = card((name, args) => {
    if (name === 'opencode_switch') {
      globalEngine = args.engine ?? globalEngine;
      return { ...panelData(name), engine: globalEngine };
    }
    if (name === 'opencode_list_models') {
      reads.push([args.engine, args.workspace]);
      return { models: ['fake/a', 'fake/b'], variants: { 'fake/b': ['max'] } };
    }
    if (name !== 'opencode_project') return panelData(name);
    if (args.action === 'list') return { projects: [] };
    if (args.action === 'save') saved = args.overrides;
    if (args.action === 'reset') saved = { paused: false, model: null, outputDirectory: null };
    return { workspace: args.workspace, saved: args.action !== 'reset', overrides: saved,
      global: { engine: globalEngine, model: 'fake/a', outputDirectory: '' },
      effective: { enabled: true, engine: saved.engine ?? globalEngine, model: '' } };
  });
  await ui.open(panelResult);
  await ui.click('scope-project');
  const workspace = 'D:\\项目';
  ui.element('project-path').value = workspace;
  await ui.click('project-load');
  const choice = ui.element('project-engine');
  const effective = ui.element('project-effective');
  const tip = ui.element('project-engine-tip-title');
  assert.equal(choice.value, '');
  assert.equal(tip.textContent, '分工协作');
  assert.match(ui.element('project-engine-inherit').textContent, /DeepSeek Harness/);
  assert.equal(ui.element('project-opencode').hidden, true);
  assert.doesNotMatch(effective.textContent, /fake/);
  assert.deepEqual(reads, [['dsh', undefined], ['dsh', workspace]]);
  choice.value = 'opencode';
  choice.listeners.change();
  assert.equal(tip.textContent, '日常开发');
  assert.equal(ui.element('engine-tip-title').textContent, '分工协作');
  await flush();
  assert.equal(ui.element('project-opencode').hidden, false);
  assert.equal(ui.element('project-variant').value, 'max');
  assert.deepEqual(reads, [['dsh', undefined], ['dsh', workspace], [undefined, workspace]]);
  await ui.click('project-save');
  assert.equal(saved.engine, 'opencode');
  assert.match(effective.textContent, /OpenCode · fake\/b#max/);
  choice.value = 'dsh';
  choice.listeners.change();
  await ui.click('project-save');
  assert.equal(saved.engine, 'dsh');
  assert.equal(saved.model, 'fake/b#max');
  assert.match(effective.textContent, /DeepSeek Harness/);
  assert.doesNotMatch(effective.textContent, /fake/);
  choice.value = '';
  choice.listeners.change();
  await ui.click('project-save');
  assert.equal(saved.engine, null);
  assert.equal(tip.textContent, '分工协作');
  await ui.click('scope-global');
  const global = ui.element('execution-engine');
  global.value = 'opencode';
  await global.listeners.change();
  await ui.click('scope-project');
  assert.equal(choice.value, '');
  assert.equal(tip.textContent, '日常开发');
  assert.equal(ui.element('project-opencode').hidden, false);
  assert.match(effective.textContent, /OpenCode · fake\/b#max/);
  await ui.click('project-reset');
  assert.equal(choice.value, '');
  assert.match(effective.textContent, /OpenCode · fake\/a/);
  assert.deepEqual(reads, [['dsh', undefined], ['dsh', workspace], [undefined, workspace], [undefined, undefined]]);
  await ui.teardown();
});

test('不同引擎的任务卡、最近一次、任务和历史按各自记录展示，旧任务默认 OpenCode', async () => {
  const job = { ticket: 'job', workspace: 'D:\\项目', createdAt: 1, engine: 'dsh', ...running,
    activity: { steps: 1, tools: 2, testBlocked: 2, events: [], team: { total: 2,
      members: [{ name: 'waves', role: '海浪设计', status: 'done' }] } },
    dshModel: 'demo/route/model', dshEffort: 'max', dshTeam: true, reviewOwner: 'antigravity', planOmitted: true };
  const items = [job, { ...job, ticket: 'legacy', engine: undefined, activity: undefined }];
  const ui = card((name, args) => {
    if (name === 'opencode_job_status') return { ...job, ...done };
    if (name === 'opencode_history') return { items, page: 1, pages: 1, total: items.length };
    if (name === 'opencode_tasks') return { items, limit: 2 };
    if (name === 'opencode_switch') return { ...panelData(name), last: job };
    if (name === 'opencode_project') return { projects: [] };
    if (name === 'opencode_self_check') return { engine: 'dsh', project: { workspace: args.workspace }, checkedAt: 1, checks: [] };
    return panelData(name);
  });
  await ui.open();
  assert.match(ui.element('status-title').textContent, /DeepSeek Harness 执行状态/);
  assert.match(textOf(ui.element('activity-events')), /主智能体.*子智能体 1 个.*waves.*海浪设计.*执行完成.*已拦截测试代码 2 次/);
  assert.match(ui.element('handoff-plan-text').textContent, /DeepSeek Harness/);
  assert.match(ui.element('run-result').items[0].items.join(''), /DeepSeek Harness 报告/);
  await ui.open(panelResult);
  assert.equal(ui.element('execution-engine').value, 'opencode');
  assert.match(ui.element('status-title').textContent, /DeepSeek Harness/);
  for (const [nav, list] of [['nav-tasks', 'task-list'], ['nav-history', 'history-list']]) {
    await ui.click(nav);
    const rows = ui.element(list).items;
    if (nav === 'nav-history') {
      rows[0].open = true;
      rows[0].listeners.toggle();
    }
    assert.match(textOf(rows[0]), /DeepSeek Harness/);
    assert.match(textOf(rows[0]), /demo\/route\/model · 推理 Max · 团队开启/);
    assert.match(textOf(rows[0]), /智能体 2 个/);
    assert.match(textOf(rows[0]), /waves.*海浪设计.*执行完成/);
    assert.doesNotMatch(textOf(rows[0]), /OpenCode/);
    assert.match(textOf(rows[1]), /OpenCode/);
    assert.doesNotMatch(textOf(rows[1]), /demo\/route\/model/);
  }
  await ui.click('nav-diagnostics');
  ui.element('check-workspace').value = job.workspace;
  await ui.click('run-check');
  assert.match(ui.element('check-feedback').textContent, /项目 · DeepSeek Harness/);
  await ui.teardown();
});

function textOf(element) {
  return [element.textContent, ...(element.items ?? []).map(textOf)].join(' ');
}

function findButton(element, label) {
  if (element?.textContent === label && element.listeners?.click) return element;
  for (const item of element?.items ?? []) {
    const found = findButton(item, label);
    if (found) return found;
  }
  return undefined;
}

function buttonsOf(element, label, result = []) {
  if (element?.textContent === label && element.listeners?.click) result.push(element);
  for (const item of element?.items ?? []) buttonsOf(item, label, result);
  return result;
}

test('全局模型名称与供应商和多段 ID 同时展示，同名可区分，刷新名称保留等级，缺名回退', async () => {
  const first = 'studio/auto/flash';
  const second = 'other/auto/flash';
  let name = 'Flash ——分组 · 快速';
  let selection = first + '#high';
  const writes = [];
  const ui = card((tool, args) => {
    if (tool === 'opencode_list_models') return {
      models: [first, second, 'local/unknown'], names: { [first]: name, [second]: name },
      variants: { [first]: ['high'], [second]: ['low'] },
    };
    if (tool === 'opencode_switch') {
      if (args.model !== undefined) {
        selection = args.model;
        writes.push(selection);
      }
      return { ...panelData(tool), model: selection };
    }
    return panelData(tool);
  });
  await ui.open(panelResult);
  const model = ui.element('execution-model');
  assert.equal(model.items[1].label, name + ' · ' + first);
  assert.equal(model.items[2].label, name + ' · ' + second);
  assert.equal(model.items[3].label, 'local/unknown');
  assert.equal(ui.element('execution-name').textContent, name);
  assert.equal(ui.element('execution-provider').textContent, 'studio');
  assert.equal(ui.element('execution-id').textContent, '/auto/flash');
  name = '<b>新名称</b>';
  await ui.click('refresh-models');
  assert.equal(ui.element('execution-name').textContent, name);
  assert.equal(ui.element('execution-variant').value, 'high');
  assert.deepEqual(writes, []);
  model.value = second;
  await model.listeners.change();
  assert.equal(ui.element('execution-provider').textContent, 'other');
  assert.equal(ui.element('execution-variant').value, '');
  model.value = 'local/unknown';
  await model.listeners.change();
  assert.equal(ui.element('execution-selection').hidden, true);
  assert.equal(model.title, '');
  assert.deepEqual(writes, [second, 'local/unknown']);
  await ui.teardown();
});

test('任务和历史按工作目录使用已有的显示名，保留等级，切页无需再次查询模型', async () => {
  const workspace = 'D:\\Work';
  const items = ['d:\\work', 'D:\\Other'].map((dir, i) => ({
    ticket: String(i), workspace: dir, plan: '检查选择', model: 'fake/a#high', createdAt: 1, ...running,
  }));
  let reads = 0;
  const ui = card((name, args) => {
    if (name === 'opencode_list_models') {
      ++reads;
      return { models: ['fake/a'], names: { 'fake/a': args.workspace ? '项目名称' : '全局名称' } };
    }
    if (name === 'opencode_project') return args.action === 'list' ? { projects: [] } : {
      workspace, global: { outputDirectory: '' }, effective: { enabled: true, model: 'fake/a#high' },
      overrides: { model: null, outputDirectory: null, paused: false },
    };
    if (name === 'opencode_history') return { items, page: 1, pages: 1, total: 2 };
    if (name === 'opencode_tasks') return { items, limit: 3 };
    return panelData(name);
  });
  await ui.open(panelResult);
  await ui.click('scope-project');
  ui.element('project-path').value = workspace;
  await ui.click('project-load');
  assert.match(ui.element('project-effective').textContent, /项目名称 · fake\/a#high/);
  await ui.click('nav-tasks');
  const tasks = ui.element('task-list').items;
  assert.match(textOf(tasks[0]), /项目名称 · fake\/a#high/);
  assert.match(textOf(tasks[1]), /全局名称 · fake\/a#high/);
  await ui.click('nav-history');
  const rows = ui.element('history-list').items;
  for (const row of rows) {
    row.open = true;
    row.listeners.toggle();
  }
  assert.match(textOf(rows[0]), /项目名称 · fake\/a#high/);
  assert.match(textOf(rows[1]), /全局名称 · fake\/a#high/);
  assert.equal(reads, 2);
  await ui.teardown();
});

test('执行等级跟随所选模型，保存失败回退，切换模型清空旧等级，刷新不覆盖已有选择', async () => {
  let selection = 'fake/a#high';
  let levels = ['low', 'high', 'custom'];
  let reads = 0;
  const ui = card((name, args) => {
    if (name === 'opencode_list_models') {
      ++reads;
      return { models: ['fake/a', 'fake/b'], variants: { 'fake/a': levels } };
    }
    if (name === 'opencode_switch') {
      if (args.model === 'fake/a#low') throw new Error('只读');
      selection = args.model ?? selection;
      return { ...panelData(name), model: selection };
    }
    return panelData(name);
  });
  await ui.open(panelResult);
  const model = ui.element('execution-model');
  const level = ui.element('execution-variant');
  assert.equal(model.value, 'fake/a');
  assert.equal(level.value, 'high');
  assert.deepEqual(level.items.map((option) => option.value), ['', ...levels]);
  level.value = 'low';
  await level.listeners.change();
  assert.equal(level.value, 'high');
  assert.match(ui.element('model-feedback').textContent, /只读/);
  level.value = 'custom';
  await level.listeners.change();
  assert.equal(selection, 'fake/a#custom');
  assert.equal(reads, 1);
  levels = ['max'];
  await ui.click('refresh-models');
  assert.equal(level.value, 'custom');
  assert.match(level.items.at(-1).label, /未列出/);
  level.value = '';
  await level.listeners.change();
  assert.equal(selection, 'fake/a');
  level.value = 'max';
  await level.listeners.change();
  model.value = 'fake/b';
  await model.listeners.change();
  assert.equal(selection, 'fake/b');
  assert.equal(level.value, '');
  assert.equal(level.disabled, true);
  model.value = '';
  await model.listeners.change();
  assert.equal(selection, '');
  assert.equal(level.disabled, true);
  assert.equal(reads, 2);
});

test('空闲设置页只保留一个慢刷新，重复切页不重查，任务页、历史和自检无设置轮询', async () => {
  const calls = [];
  const ui = card((name, args) => {
    calls.push(name);
    if (name === 'opencode_tasks') return { limit: 3, items: [] };
    if (name === 'opencode_history') return { items: [], page: args.page, pages: 1, total: 0 };
    if (name === 'opencode_project') return { projects: [] };
    return panelData(name);
  });
  await ui.open(panelResult);
  await ui.click('nav-settings');
  assert.equal(await ui.tick(), 15_000);
  assert.equal(calls.filter((name) => name === 'opencode_switch').length, 2);
  await ui.click('nav-tasks');
  await ui.click('nav-tasks');
  assert.equal(calls.filter((name) => name === 'opencode_tasks').length, 1);
  assert.equal(ui.element('task-selection').hidden, true);
  assert.equal(ui.element('task-filter').hidden, true);
  assert.equal(ui.element('task-empty').hidden, false);
  assert.equal(await ui.tick(), 10_000);
  await ui.click('nav-history');
  assert.equal(ui.timers.size, 0);
  await ui.click('nav-diagnostics');
  assert.equal(ui.timers.size, 0);
  await ui.click('nav-settings');
  assert.equal(calls.filter((name) => name === 'opencode_switch').length, 3);
  assert.equal(calls.filter((name) => name === 'opencode_list_models').length, 1);
  await ui.teardown();
});

test('任务卡隐藏暂停，恢复只同步一次，相同进度保留事件节点和结果，终态不再唤醒', async () => {
  const activity = { steps: 1, tools: 1, events: [{ label: '写入文件', at: Date.now() }] };
  const ui = card([{ ...running, activity }, { ...running, activity: structuredClone(activity) }, done]);
  await ui.open();
  const events = ui.element('activity-events').items;
  const result = ui.element('run-result').items;
  await ui.hide(true);
  assert.equal(ui.timers.size, 0);
  assert.equal(ui.calls(), 1);
  await ui.hide(false);
  assert.equal(ui.calls(), 2);
  assert.equal(ui.element('activity-events').items, events);
  assert.equal(ui.element('run-result').items, result);
  assert.equal(await ui.tick(), 1000);
  await ui.hide(true);
  await ui.hide(false);
  assert.equal(ui.calls(), 3);
  assert.equal(ui.timers.size, 0);
});

test('隐藏期间收到的在途响应不安排后台轮询，切页与关闭后不会唤醒旧请求', async () => {
  let resolveTask;
  let count = 0;
  const ui = card((name) => {
    if (name === 'opencode_project') return { projects: [] };
    if (name !== 'opencode_tasks') return panelData(name);
    count++;
    return new Promise((resolve) => { resolveTask = resolve; });
  });
  await ui.open(panelResult);
  await ui.click('nav-tasks');
  await ui.hide(true);
  resolveTask({ limit: 3, items: [] });
  await flush();
  assert.equal(ui.timers.size, 0);
  await ui.hide(false);
  assert.equal(count, 2);
  await ui.click('nav-diagnostics');
  resolveTask({ limit: 3, items: [] });
  await flush();
  assert.equal(ui.timers.size, 0);
  await ui.click('nav-settings');
  await ui.hide(true);
  await ui.teardown();
  await ui.hide(false);
  assert.equal(ui.timers.size, 0);
  assert.equal(count, 2);
});

test('项目切换不等待模型 CLI，迟到的旧列表不会覆盖新项目或其已保存的模型', async () => {
  const pending = new Map();
  const ui = card((name, args) => {
    if (name === 'opencode_list_models' && args.workspace) return new Promise((resolve) => pending.set(args.workspace, resolve));
    if (name !== 'opencode_project') return panelData(name);
    if (args.action === 'list') return { projects: [] };
    return { workspace: args.workspace, global: { outputDirectory: '' }, effective: { enabled: true },
      overrides: { model: 'fake/saved', outputDirectory: 'reports', paused: false } };
  });
  await ui.open(panelResult);
  await ui.click('scope-project');
  for (const key of ['first', 'second']) {
    const path = ui.element('project-path');
    path.value = key;
    path.listeners.input();
    await ui.click('project-load');
    assert.equal(ui.element('project-editor').hidden, false);
    assert.equal(ui.element('project-model').disabled, true);
    assert.equal(ui.element('project-output').disabled, false);
    assert.equal(ui.element('project-save').disabled, false);
  }
  pending.get('second')({ models: ['fake/new'], names: { 'fake/new': '第二项目' } });
  await flush();
  pending.get('first')({ models: ['fake/stale'], names: { 'fake/new': '旧项目' } });
  await flush();
  const model = ui.element('project-model');
  assert.equal(model.value, 'fake/saved');
  assert.equal(model.disabled, false);
  assert.deepEqual(model.items.map((item) => item.value), ['@inherit', '', 'fake/new', 'fake/saved']);
  assert.equal(model.items[2].label, '第二项目 · fake/new');
  assert.equal(model.items[3].label, 'fake/saved');
  assert.equal(ui.element('project-selection').hidden, true);
  await ui.teardown();
});

test('历史页只渲染展开的详情，切回保留页码，后台不轮询，活动转终态后停止', async () => {
  const reads = [];
  let queries = 0;
  const ui = card((name, args) => {
    if (name === 'opencode_history') {
      reads.push(args.page);
      return { items: [{ ...running, ticket: 'same', createdAt: 1, workspace: 'project', plan: '测试' }],
        pages: 2, total: 9, page: args.page };
    }
    if (name === 'opencode_job_status') return ++queries === 1 ? running : done;
    return panelData(name);
  });
  await ui.open(panelResult);
  await ui.click('nav-history');
  await ui.click('history-next');
  await ui.click('nav-settings');
  await ui.click('nav-history');
  assert.deepEqual(reads, [1, 2, 2]);
  const row = ui.element('history-list').items[0];
  assert.equal(row.items.length, 1);
  await ui.hide(true);
  assert.equal(ui.timers.size, 0);
  await ui.hide(false);
  assert.equal(queries, 1);
  assert.equal(ui.element('history-list').items[0], row);
  row.open = true;
  row.listeners.toggle();
  row.listeners.toggle();
  assert.equal(row.items.length, 2);
  assert.equal(await ui.tick(), 5000);
  assert.equal(ui.element('history-list').items[0].open, true);
  assert.equal(ui.timers.size, 0);
  await ui.teardown();
});

test('手动刷新明确绕过模型缓存，切换到自检页时开关保存失败仍能看见原因', async () => {
  const reads = [];
  const ui = card((name, args) => {
    if (name === 'opencode_switch' && args.enabled !== undefined) throw new Error('只读');
    if (name === 'opencode_list_models') reads.push(args.refresh);
    if (name === 'opencode_project') return { projects: [] };
    return panelData(name);
  });
  await ui.open(panelResult);
  await ui.click('refresh-models');
  assert.deepEqual(reads, [undefined, true]);
  await ui.click('nav-diagnostics');
  const toggle = ui.element('auto-execute');
  toggle.checked = false;
  await toggle.listeners.change();
  assert.equal(toggle.checked, true);
  assert.match(ui.element('switch-feedback').textContent, /只读/);
  assert.equal(ui.element('hint').textContent, 'Antigravity 分析和审查，所选引擎负责实施。');
  assert.equal(ui.timers.size, 0);
  await ui.teardown();
});

test('项目编辑器独立保存模型和目录，可恢复继承，切换工作目录时隐藏旧表单', async () => {
  let saved;
  const workspace = 'D:\\项目';
  const ui = card((name, args) => {
    if (name === 'opencode_list_models' && args.workspace) {
      return { models: ['fake/b'], names: { 'fake/b': '项目模型' }, variants: { 'fake/b': ['max'] } };
    }
    if (name !== 'opencode_project') return panelData(name);
    if (args.action === 'list') return { projects: [{ workspace, saved: Boolean(saved) }] };
    assert.equal(args.workspace, workspace);
    if (args.action === 'save') saved = args.overrides;
    if (args.action === 'reset') saved = undefined;
    return { workspace, saved: Boolean(saved), overrides: saved ?? { model: null, outputDirectory: null, paused: false },
      global: { outputDirectory: 'reports' }, effective: { enabled: true, model: saved?.model ?? 'fake/a', outputDirectory: 'reports' } };
  });
  await ui.open({ _meta: { opencodePanel: 'demo' } });
  await ui.click('scope-project');
  const list = ui.element('project-list');
  list.value = workspace;
  await list.listeners.change();
  await flush();
  assert.equal(ui.element('project-editor').hidden, false);
  assert.equal(ui.element('project-model').disabled, false);
  assert.equal(ui.element('project-output').disabled, true);
  assert.equal(ui.element('project-variant').disabled, true);
  ui.element('project-model').value = 'fake/b';
  ui.element('project-model').listeners.change();
  assert.equal(ui.element('project-variant').disabled, false);
  ui.element('project-variant').value = 'max';
  ui.element('project-inherit').checked = false;
  ui.element('project-inherit').listeners.change();
  ui.element('project-output').value = '文档';
  ui.element('project-verifier').value = 'npm.cmd test';
  ui.element('project-verifier-timeout').value = '45';
  await ui.click('project-save');
  assert.equal(saved.outputDirectory, '文档');
  assert.equal(saved.model, 'fake/b#max');
  assert.equal(ui.element('project-model').value, 'fake/b');
  assert.equal(ui.element('project-name').textContent, '项目模型');
  assert.equal(ui.element('project-provider').textContent, 'fake');
  assert.match(ui.element('project-effective').textContent, /项目模型 · fake\/b#max/);
  assert.equal(ui.element('project-variant').value, 'max');
  assert.equal(saved.verifier.command, 'npm.cmd test');
  assert.equal(saved.verifier.timeoutSeconds, 45);
  await ui.click('project-reset');
  assert.equal(saved, undefined);
  assert.equal(ui.element('project-selection').hidden, true);
  assert.equal(ui.element('project-variant').disabled, true);
  assert.equal(ui.element('project-inherit').checked, true);
  assert.equal(ui.element('project-verifier').value, '');
  ui.element('project-path').listeners.input();
  assert.equal(ui.element('project-editor').hidden, true);
  await ui.teardown();
});

test('任务管理筛选后仅停止当前选择，取消确认和自动刷新不会误操作', async () => {
  let stopped, saved = 3;
  const items = [
    { ticket: 'A', workspace: 'D:\\甲', plan: '第一项', ...running },
    { ticket: 'B', workspace: 'D:\\乙', plan: '第二项', ...running },
    { ticket: 'C', workspace: 'D:\\甲', plan: '第三项', status: 'queued', canStop: true, position: 1 },
  ];
  const ui = card((name, args) => {
    if (name === 'opencode_tasks') {
      if (args.limit) saved = args.limit;
      return { items, limit: saved };
    }
    if (name === 'opencode_jobs_stop') {
      stopped = Array.from(args.tickets);
      return { results: stopped.map((ticket) => ({ ticket, requested: true })) };
    }
    return panelData(name);
  });
  await ui.open({ _meta: { opencodePanel: 'demo' } });
  await ui.click('nav-tasks');
  assert.equal(ui.element('task-running').textContent, '2');
  assert.equal(ui.element('task-queued').textContent, '1');
  const limit = ui.element('task-limit');
  limit.value = '2';
  await limit.listeners.change();
  assert.equal(saved, 2);
  const filter = ui.element('task-filter');
  filter.value = 'D:\\甲';
  filter.listeners.change();
  assert.equal(ui.element('task-list').items.length, 2);
  const all = ui.element('task-all');
  all.checked = true;
  all.listeners.change();
  await ui.click('task-stop');
  assert.equal(stopped, undefined);
  await ui.click('task-cancel');
  await ui.tickAt(1000);
  assert.equal(all.checked, true);
  await ui.click('task-stop');
  assert.equal(stopped, undefined);
  await ui.click('task-stop');
  assert.deepEqual(stopped, ['A', 'C']);
  await ui.click('nav-settings');
  assert.equal(ui.timers.size, 1);
  await ui.teardown();
  assert.equal(ui.timers.size, 0);
});

test('新版重试先确认三项选择，取消保留原状态，确认后跟踪新任务', async () => {
  const decisions = [];
  const ui = card((name, args) => {
    if (name === 'opencode_job_status') return args.ticket === 'old'
      ? { status: 'failed', engine: 'dsh', canRetry: true, confirmRetry: true }
      : { status: 'running', engine: 'claude', retryOf: 'old' };
    if (name === 'opencode_job_retry') return awaitingChoice;
    if (name === 'opencode_list_models') return { models: ['opus'], efforts: ['low', 'high'] };
    assert.equal(name, 'opencode_execution_choice');
    decisions.push(args);
    return args.action === 'cancel' ? { cancelledBeforeStart: true } : { ticket: 'one', retryOf: 'old', created: true };
  });
  await ui.open({ structuredContent: { status: 'accepted', ticket: 'old' } });
  const note = ui.element('retry-note');
  const retry = ui.element('retry-run');
  const cancelled = retry.listeners.click();
  await flush();
  assert.equal(note.hidden, false);
  assert.equal(decisions.length, 0);
  await control(note, '取消')();
  await cancelled;
  assert.equal(retry.disabled, false);
  assert.equal(ui.element('last').textContent, '执行失败');
  const confirmed = retry.listeners.click();
  await flush();
  await control(note, 'Claude Code')();
  await flush();
  await control(note, '确认执行')();
  await confirmed;
  assert.deepEqual(decisions.map(d => d.action), ['cancel', 'confirm']);
  assert.equal(decisions[1].selection.model, 'opus');
  assert.equal(decisions[1].selection.effort, 'low');
  assert.equal(ui.element('last').textContent, '执行中');
  assert.equal(note.hidden, true);
});

test('兼容旧服务的失败会话卡一键重试，后续轮询和停止均绑定新任务', async () => {
  const received = [];
  const ui = card((name, args) => {
    received.push([name, args.ticket]);
    if (name === 'opencode_job_retry') {
      assert.equal(Object.hasOwn(args, 'engine'), false);
      return { ticket: 'new' };
    }
    if (name === 'opencode_job_stop') return { status: 'stopped', retryOf: 'old' };
    if (args.ticket === 'old') return { status: 'startup_failed', canRetry: true };
    return { ...running, retryOf: 'old' };
  });
  await ui.open({ isError: true, _meta: { opencodeRun: { ticket: 'old' } } });
  assert.equal(ui.element('retry-run').hidden, false);
  assert.equal(ui.element('retry-note').items.length, 1, '旧服务未声明切换能力时只提供普通重试');
  await ui.click('retry-run');
  assert.equal(ui.element('retry-run').hidden, true);
  assert.equal(ui.element('status-title').textContent, 'OpenCode 重试状态');
  await ui.click('stop-run');
  assert.deepEqual(received, [
    ['opencode_job_status', 'old'], ['opencode_job_retry', 'old'],
    ['opencode_job_status', 'new'], ['opencode_job_stop', 'new'],
  ]);
  assert.equal(ui.timers.size, 0);
});

test('会话卡改用 OpenCode 须确认，取消、旧确认及连点均不重复提交，后续状态绑定新任务', async () => {
  const attempts = [];
  let finish;
  const ui = card((name, args) => {
    if (name === 'opencode_job_retry') {
      attempts.push({ ...args });
      return new Promise((resolve) => { finish = resolve; });
    }
    assert.equal(name, 'opencode_job_status');
    if (args.ticket === 'job') return { status: 'startup_failed', engine: 'dsh', retryEngine: 'opencode',
      canRetry: true, problem: 'MISSING_CREDENTIAL · 当前供应商缺少凭据。' };
    assert.equal(args.ticket, 'new');
    return { ...done, engine: 'opencode', retryOf: 'job' };
  });
  await ui.open();
  const options = ui.element('retry-note');
  const initial = ui.element('retry-run');
  const choose = control(options, '改用 OpenCode 重试');
  await choose();
  assert.match(options.items[0].textContent, /仅本次.*OpenCode.*当前.*不修改默认引擎/);
  assert.equal(initial.disabled, true);
  const stale = control(options, '确认重试');
  await ui.click('retry-run');
  await control(options, '取消')();
  assert.equal(initial.disabled, false);
  assert.equal(attempts.length, 0);
  await choose();
  await stale();
  assert.equal(attempts.length, 0);
  const confirm = control(options, '确认重试');
  const pending = confirm();
  await confirm();
  await ui.click('retry-run');
  assert.equal(initial.disabled, true);
  assert.equal(options.hidden, true);
  assert.deepEqual(attempts, [{ ticket: 'job', engine: 'opencode' }]);
  finish({ ticket: 'new', engine: 'opencode' });
  await pending;
  assert.equal(ui.element('status-title').textContent, 'OpenCode 重试状态');
  assert.equal(ui.element('last').dataset.state, 'done');
  assert.equal(options.hidden, true);
  assert.equal(initial.hidden, true);
  assert.equal(ui.timers.size, 0);
});

test('会话卡切换失败仍展示原任务和后端提示，不自动重试或把响应当作切换成功', async () => {
  const attempts = [];
  const ui = card((name, args) => {
    if (name === 'opencode_job_status') return { status: 'failed', engine: 'opencode', retryEngine: 'dsh',
      canRetry: true, problem: '上次失败原因' };
    assert.equal(name, 'opencode_job_retry');
    attempts.push({ ...args });
    if (attempts.length === 1) throw new Error('此任务已用 OpenCode 重试，请在任务历史中查看重试记录。');
    return { ticket: 'other', engine: 'opencode' };
  });
  await ui.open();
  const options = ui.element('retry-note');
  for (const message of [/已用 OpenCode/, /未确认重试/]) {
    await control(options, '改用 DeepSeek Harness 重试')();
    await control(options, '确认重试')();
    assert.match(ui.element('stop-feedback').textContent, message);
    assert.equal(ui.element('stop-feedback').hidden, false);
    assert.equal(ui.element('retry-run').disabled, false);
    assert.equal(options.hidden, false);
    assert.match(ui.element('run-result').items[0].items.join(''), /上次失败原因/);
    assert.equal(ui.element('last').dataset.state, 'failed');
    assert.equal(ui.timers.size, 0);
  }
  assert.deepEqual(attempts, Array(2).fill({ ticket: 'job', engine: 'dsh' }));
});

test('已重试的卡片可直接查看后续任务，不会重复提交', async () => {
  const ui = card((name, args) => {
    assert.equal(name, 'opencode_job_status');
    return args.ticket === 'job' ? { status: 'failed', retryTicket: 'new' } : done;
  });
  await ui.open();
  assert.equal(ui.element('retry-run').textContent, '查看重试');
  assert.equal(ui.element('retry-note').hidden, true);
  await ui.click('retry-run');
  assert.equal(ui.element('last').dataset.state, 'done');
});

const retryId = 'c9bb1e2a-4244-85a6-9abe-1dab00123456';
const retryResult = { ...done, engine: 'dsh', reviewOwner: 'antigravity', ticket: retryId, retryOf: 'job' };

test('原卡重试立即向当前会话发送新编号一次，后台轮询、重挂载和重复点击均不重发', async () => {
  let started = 0;
  let complete = false;
  const messages = [];
  const ui = card((name, args) => {
    if (name === 'opencode_job_retry') {
      started++;
      return { ...retryResult, ...running, created: true };
    }
    assert.equal(name, 'opencode_job_status');
    if (args.ticket === 'job') return { status: 'failed', canRetry: !started, retryTicket: started ? retryId : undefined,
      reviewOwner: 'antigravity', engine: 'dsh', problem: 'private error' };
    assert.equal(args.ticket, retryId);
    return complete ? { ...retryResult, reviewReturned: true } : { ...retryResult, ...running };
  }, { message(payload) { messages.push(payload); return {}; } });
  await ui.open();
  assert.equal(ui.element('retry-run').textContent, '重试并审查');
  await Promise.all([ui.click('retry-run'), ui.click('retry-run')]);
  assert.equal(started, 1);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].role, 'user');
  const text = messages[0].content[0].text;
  assert.match(text, /opencode_await_result/);
  assert.ok(text.includes(retryId));
  assert.doesNotMatch(text, /private error|opencode_execute_plan|\[SUCCESS\]/);
  assert.match(ui.element('retry-review').items[0].textContent, /已向本会话发送/);
  complete = true;
  await ui.tick();
  await ui.open();
  assert.equal(ui.element('last').dataset.state, 'done');
  assert.equal(ui.element('review-status').hidden, true);
  assert.match(ui.element('retry-review').items[0].textContent, /已读取重试结果/);
  assert.equal(messages.length, 1);
  assert.equal(started, 1);
  assert.equal(ui.timers.size, 0);
});

test('旧卡追踪多次重试，补发只读审查不重跑，不重复发送，拒收后可复制', async () => {
  let sent = 0;
  let copied;
  const ui = card((name, args) => {
    assert.equal(name, 'opencode_job_status');
    if (args.ticket === retryId) return { ...retryResult, retryOf: 'second' };
    return { status: 'failed', reviewOwner: 'antigravity', retryTicket: args.ticket === 'job' ? 'second' : retryId };
  }, { message() { sent++; return { isError: true }; }, clipboard: { writeText(text) { copied = text; } } });
  await ui.open();
  assert.equal(sent, 0);
  assert.equal(ui.element('last').dataset.state, 'done');
  const area = ui.element('retry-review');
  const send = control(area, '补发审查');
  await Promise.all([send(), send()]);
  assert.equal(sent, 1);
  assert.match(area.items[0].textContent, /拒绝/);
  await control(area, '复制审查请求')();
  assert.ok(copied.includes(retryId));
  assert.equal(ui.element('last').dataset.state, 'done');
});

test('改用另一引擎的并发重试只由创建者申请审查，超时不自动重发', async () => {
  for (const created of [false, true]) {
    let sent = 0;
    const ui = card((name, args) => {
      if (name === 'opencode_job_retry') {
        assert.equal(args.engine, 'dsh');
        return { ...retryResult, created };
      }
      return args.ticket === 'job' ? { status: 'failed', engine: 'opencode', retryEngine: 'dsh',
        canRetry: true, reviewOwner: 'antigravity' } : retryResult;
    }, { message() { sent++; throw new Error('timeout'); } });
    await ui.open();
    const options = ui.element('retry-note');
    await control(options, '改用 DeepSeek Harness 重试')();
    await control(options, '确认重试并审查')();
    assert.equal(sent, created ? 1 : 0);
    const review = ui.element('retry-review');
    if (created) assert.match(review.items[0].textContent, /未确认/);
    else assert.ok(control(review, '补发审查'));
    assert.equal(ui.timers.size, 0);
  }
});

test('不支持消息的会话仅提供手动复制请求，不误报已审查', async () => {
  const ui = card([retryResult]);
  await ui.open({ structuredContent: { status: 'accepted', ticket: retryId } });
  const area = ui.element('retry-review');
  assert.equal(area.hidden, false);
  await control(area, '复制审查请求')();
  assert.equal(area.items[1].selected, true);
  assert.match(area.items[1].value, /opencode_await_result/);
  assert.ok(area.items[1].value.includes(retryId));
});

test('历史记录可仅本次改用 Harness，离开历史后旧确认失效，保留原任务并展开重试任务', async () => {
  const attempts = [];
  const old = { ticket: 'first', status: 'failed', engine: 'opencode', createdAt: 1, workspace: 'C:\\projects' };
  let next;
  const ui = card((name, args) => {
    if (name === 'opencode_history') {
      const items = next ? [next, { ...old, retryTicket: next.ticket }] : [{ ...old, canRetry: true, retryEngine: 'dsh' }];
      return { items, page: 1, total: items.length, pages: 1 };
    }
    if (name === 'opencode_job_retry') {
      attempts.push({ ...args });
      next = { ...old, ...done, ticket: 'second', engine: 'dsh', retryOf: old.ticket };
      return next;
    }
    if (name === 'opencode_switch') assert.deepEqual({ ...args }, { panel: 'demo' });
    return panelData(name);
  });
  await ui.open(panelResult);
  await ui.click('nav-history');
  const list = ui.element('history-list');
  const first = list.items[0];
  first.open = true;
  first.listeners.toggle();
  await control(first, '改用 DeepSeek Harness 重试')();
  const expired = control(first, '确认重试');
  await ui.click('nav-settings');
  await expired();
  assert.equal(attempts.length, 0);
  await ui.click('nav-history');
  await control(list, '改用 DeepSeek Harness 重试')();
  await control(list, '取消')();
  await control(list, '改用 DeepSeek Harness 重试')();
  await expired();
  assert.equal(attempts.length, 0);
  const confirm = control(list, '确认重试');
  await Promise.all([confirm(), confirm()]);
  assert.deepEqual(attempts, [{ ticket: 'first', engine: 'dsh' }]);
  assert.equal(list.items.length, 2);
  assert.equal(list.items[0].open, true);
  assert.match(list.items[0].items[0].items[1].textContent, /DeepSeek Harness/);
  assert.equal(list.items[1].items[1].items.some((item) => item.className === 'job-actions'), false);
  assert.equal(ui.element('execution-engine').value, 'opencode');
  await ui.teardown();
});

test('设置页可保存清理策略、翻页查看任务、重试并显示自检结果', async () => {
  let days = 30;
  let retried = false;
  const ui = card((name, args) => {
    if (name === 'opencode_switch') return { enabled: true, model: '', outputDirectory: '' };
    if (name === 'opencode_list_models') return { models: ['fake/a'] };
    if (name === 'opencode_log_policy') {
      if (args.days !== undefined) days = args.days;
      return { days };
    }
    if (name === 'opencode_history') return {
      page: args.page, pages: 2, total: 9, items: [{
        ticket: retried ? 'new-task' : 'old-task', createdAt: Date.now(), workspace: 'D:\\项目',
        plan: '测试计划', status: retried ? 'done' : 'failed', canRetry: !retried,
      }],
    };
    if (name === 'opencode_job_retry') {
      assert.equal(args.ticket, 'old-task');
      assert.equal(Object.hasOwn(args, 'engine'), false);
      retried = true;
      return { ticket: 'new-task' };
    }
    if (name === 'opencode_self_check') return {
      checkedAt: Date.now(), checks: [{ title: '模型', status: 'warning', message: '请重新选择' }],
    };
    throw new Error(name);
  });
  await ui.open({ _meta: { opencodePanel: 'panel' } });
  const select = ui.element('retention-days');
  assert.equal(select.value, '30');
  select.value = '0';
  await select.listeners.change();
  assert.equal(days, 0);
  assert.match(ui.element('retention-feedback').textContent, /关闭/);
  await ui.click('nav-history');
  assert.equal(ui.element('status-view').hidden, true);
  assert.equal(ui.element('history-count').textContent, '本机任务 · 9');
  await ui.click('history-next');
  assert.equal(ui.element('history-page').textContent, '第 2 / 2 页');
  const row = ui.element('history-list').items[0];
  assert.equal(row.items.length, 1);
  row.open = true;
  row.listeners.toggle();
  const content = row.items[1];
  const retry = content.items.find((el) => el.className === 'job-actions').items[0];
  await retry.listeners.click();
  assert.equal(retried, true);
  assert.equal(ui.element('history-list').items[0].open, true);
  await ui.click('nav-diagnostics');
  await ui.click('run-check');
  assert.match(ui.element('check-feedback').textContent, /0 \/ 1 项通过/);
  assert.equal(ui.element('check-list').items[0].items[1].textContent, '请检查');
  await ui.teardown();
  assert.equal(ui.timers.size, 0);
});

test('连续通信失败会退避重试，恢复正常后重新显示停止按钮并在终态停止轮询', async () => {
  const ui = card([running, ...Array(6).fill(new Error('bridge unavailable')), running, done]);
  await ui.open();
  for (const expected of [1000, 2500, 5000, 10000, 20000, 30000]) {
    assert.equal(await ui.tick(), expected);
    assert.equal(ui.element('refresh-run').hidden, false);
    assert.equal(ui.element('stop-run').hidden, true);
  }
  assert.equal(await ui.tick(), 30000);
  assert.equal(ui.element('stop-run').hidden, false);
  assert.equal(ui.element('refresh-run').hidden, true);
  assert.equal(await ui.tick(), 1000);
  assert.equal(ui.element('last').dataset.state, 'done');
  assert.equal(ui.timers.size, 0);
});

test('手动刷新会取消旧定时器，关闭卡片停止重试', async () => {
  const ui = card([new Error('offline'), running, new Error('offline')]);
  await ui.open();
  await ui.refresh();
  assert.equal(ui.calls(), 2);
  assert.equal(ui.timers.size, 1);
  assert.equal(ui.element('last').dataset.state, 'running');
  await ui.tick();
  await ui.teardown();
  assert.equal(ui.timers.size, 0);
});

test('暂时失联和确定的未知终态分别处理，终态仍可手动刷新', async () => {
  const ui = card([{ status: 'unknown', retry: true }, { status: 'unknown' }, done]);
  await ui.open();
  await ui.tick();
  assert.equal(ui.timers.size, 0);
  assert.equal(ui.element('refresh-run').hidden, false);
  await ui.refresh();
  assert.equal(ui.element('last').dataset.state, 'done');
  assert.equal(ui.timers.size, 0);
});

function conversationBackend(initial, inheritedInput, options = {}) {
  const keys = ['engine', 'model', 'dshModel', 'dshEffort', 'dshTeam', 'claudeModel', 'claudeEffort',
    'paused', 'outputDirectory', 'opencodeMaxOutputTokens', 'dshMaxOutputTokens', 'claudeMaxOutputTokens'];
  const inherited = { enabled: true, engine: 'opencode', model: 'fake/global#high', dshModel: 'magpie/auto/global',
    dshEffort: 'low', dshTeam: true, claudeModel: null, claudeEffort: null,
    opencodeMaxOutputTokens: 128000, dshMaxOutputTokens: 128000, claudeMaxOutputTokens: 128000,
    outputDirectory: 'opencode-output', ...inheritedInput };
  const records = new Map();
  for (const item of initial) {
    records.set(item.conversationId, {
      conversationId: item.conversationId, workspace: item.workspace, title: item.title || '',
      alias: item.alias || '', updatedAt: item.updatedAt ?? Date.now(),
      overrides: { ...Object.fromEntries(keys.map((key) => [key, null])), ...(item.overrides || {}) },
    });
  }
  const calls = [];
  const models = options.models || { opencode: { models: ['demo/a', 'demo/b'], names: { 'demo/a': 'Demo A' }, variants: { 'demo/a': ['max'] } } };
  const presets = (options.presets || []).map((preset) => ({ ...preset }));
  function presetList() { return presets.map((preset) => ({ ...preset })); }
  function summary(record) {
    const o = record.overrides;
    const engine = o.engine || inherited.engine;
    const modelKey = engine === 'dsh' ? 'dshModel' : engine === 'claude' ? 'claudeModel' : 'model';
    return { engine: o.engine ?? null, model: o[modelKey] ?? null, paused: o.paused === true,
      outputDirectory: o.outputDirectory ?? null };
  }
  function stateFor(id) {
    const record = records.get(id);
    if (!record) throw new Error('missing conversation');
    const o = record.overrides;
    const engine = o.engine || inherited.engine;
    const effective = {
      enabled: inherited.enabled !== false && o.paused !== true, engine,
      model: engine === 'opencode' ? (o.model ?? inherited.model) : '',
      maxOutputTokens: o[engine + 'MaxOutputTokens'] ?? inherited[engine + 'MaxOutputTokens'] ?? 128000,
      outputDirectory: o.outputDirectory !== null && o.outputDirectory !== undefined ? o.outputDirectory : inherited.outputDirectory,
    };
    if (engine === 'dsh') {
      if (o.dshModel !== '' && (o.dshModel ?? inherited.dshModel) != null) effective.dshModel = o.dshModel ?? inherited.dshModel;
      if (o.dshEffort !== 'default' && (o.dshEffort ?? inherited.dshEffort) != null) effective.dshEffort = o.dshEffort ?? inherited.dshEffort;
      if ((o.dshTeam ?? inherited.dshTeam) != null) effective.dshTeam = o.dshTeam ?? inherited.dshTeam;
    }
    if (engine === 'claude') {
      if (o.claudeModel !== '' && (o.claudeModel ?? inherited.claudeModel) != null) effective.claudeModel = o.claudeModel ?? inherited.claudeModel;
      if (o.claudeEffort !== 'default' && (o.claudeEffort ?? inherited.claudeEffort) != null) effective.claudeEffort = o.claudeEffort ?? inherited.claudeEffort;
    }
    return {
      conversationId: record.conversationId, workspace: record.workspace, title: record.title,
      updatedAt: record.updatedAt, saved: keys.some((key) => record.overrides[key] !== null),
      alias: record.alias, inherited: { ...inherited }, overrides: { ...record.overrides },
      hiddenOverrides: options.hidden?.(record) ?? [], overridesSummary: summary(record), effective,
    };
  }
  function list() {
    return [...records.values()].map((record) => {
      const state = stateFor(record.conversationId);
      return { conversationId: record.conversationId, workspace: record.workspace, title: record.title,
        alias: record.alias, updatedAt: record.updatedAt, saved: state.saved,
        hiddenOverrides: state.hiddenOverrides, overridesSummary: state.overridesSummary,
        archived: false, pinned: false, runState: '', updateTime: null };
    });
  }
  const handler = (name, args = {}) => {
    calls.push({ name, args });
    if (name === 'opencode_preset') {
      if (args.action === 'list') return { presets: presetList() };
      if (args.action === 'create') {
        const nameValue = String(args.name ?? '').trim();
        if (!nameValue) throw new Error('预设名称不能为空。');
        if (presets.some((preset) => preset.name.toLowerCase() === nameValue.toLowerCase())) throw new Error('已存在同名预设。');
        if (presets.length >= 5) throw new Error('最多保存 5 套命名预设。');
        const { action: _action, panel: _panel, sessionToken: _token, ...fields } = args;
        const preset = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-' + String(presets.length + 1).padStart(12, '0'),
          ...fields, name: nameValue, maxOutputTokens: fields.maxOutputTokens ?? null, updatedAt: Date.now() };
        presets.push(preset);
        return { preset: { ...preset }, presets: presetList() };
      }
      if (args.action === 'update') {
        const preset = presets.find((item) => item.id === args.id);
        if (!preset) throw new Error('找不到指定预设。');
        const { action: _action, panel: _panel, sessionToken: _token, id: _id, ...fields } = args;
        if (fields.name !== undefined) {
          const nameValue = String(fields.name).trim();
          if (!nameValue) throw new Error('预设名称不能为空。');
          if (presets.some((item) => item.id !== preset.id && item.name.toLowerCase() === nameValue.toLowerCase())) {
            throw new Error('已存在同名预设。');
          }
          fields.name = nameValue;
        }
        Object.assign(preset, fields, { updatedAt: Date.now() });
        return { preset: { ...preset }, presets: presetList() };
      }
      if (args.action === 'remove') {
        const index = presets.findIndex((item) => item.id === args.id);
        if (index < 0) throw new Error('找不到指定预设。');
        presets.splice(index, 1);
        return { removed: true, presets: presetList() };
      }
      throw new Error('unknown action');
    }
    if (name === 'opencode_list_models') {
      if (args.engine === 'dsh') return { models: ['magpie/auto/a', 'magpie/auto/b'], names: { 'magpie/auto/a': 'Harness A' }, defaultModel: 'magpie/auto/a' };
      if (args.engine === 'claude') return { models: ['sonnet', 'opus'], names: { opus: 'Opus' }, efforts: ['low', 'high', 'max'], currentModel: 'sonnet', currentEffort: 'high' };
      return models.opencode;
    }
    if (name === 'opencode_switch') {
      if (args.enabled !== undefined) inherited.enabled = args.enabled;
      if (args.engine !== undefined) inherited.engine = args.engine;
      if (args.model !== undefined) inherited.model = args.model;
      for (const key of ['dshModel', 'dshEffort', 'dshTeam', 'claudeModel', 'claudeEffort',
        'opencodeMaxOutputTokens', 'dshMaxOutputTokens', 'claudeMaxOutputTokens']) {
        if (args[key] !== undefined) inherited[key] = args[key];
      }
      return { ...panelData('opencode_switch'), ...inherited, last: null };
    }
    if (name === 'opencode_project') {
      if (args.action === 'list') return { projects: [{ workspace: args.workspace || inherited.projectWorkspace || 'C:\\项目A', saved: true }] };
      if (args.action === 'save') {
        if (args.overrides?.engine) inherited.engine = args.overrides.engine;
        if (args.overrides?.dshModel) inherited.dshModel = args.overrides.dshModel;
      }
      return { workspace: args.workspace, saved: true, global: { ...inherited }, overrides: args.overrides || {},
        effective: { enabled: true, engine: inherited.engine } };
    }
    if (name === 'opencode_history') return { items: [], page: 1, pages: 1, total: 0 };
    if (name === 'opencode_tasks') return { items: [], limit: 1 };
    if (name === 'opencode_log_policy') return { days: 30 };
    if (name === 'opencode_update') return { current: '5.2.0', channel: 'stable', automatic: true };
    if (name !== 'opencode_conversation') return panelData(name);
    if (args.action === 'list') return { conversations: list() };
    if (args.action === 'prune_archived') return { removed: 1, conversationIds: [], conversations: list() };
    const record = records.get(args.conversationId);
    if (!record) throw new Error('missing conversation');
    if (args.action === 'reset') {
      record.overrides = Object.fromEntries(keys.map((key) => [key, null]));
      record.updatedAt = Date.now();
      return stateFor(args.conversationId);
    }
    if (args.action === 'save') {
      if (args.overrides) {
        for (const key of keys) {
          if (Object.hasOwn(args.overrides, key)) record.overrides[key] = args.overrides[key] ?? null;
        }
        record.overrides.paused = record.overrides.paused === true ? true : null;
      }
      if (args.alias !== undefined) record.alias = typeof args.alias === 'string' ? args.alias.trim().slice(0, 80) : '';
      record.updatedAt = Date.now();
      return stateFor(args.conversationId);
    }
    return stateFor(args.conversationId);
  };
  return { records, calls, handler, stateFor, inherited };
}

test('快速改动后立即切换会话，排队的配置仍保存到原会话和原工作区', async () => {
  const idA = '11111111-1111-4111-8111-111111111111';
  const idB = '22222222-2222-4222-8222-222222222222';
  const backend = conversationBackend([
    { conversationId: idA, workspace: 'C:\\A' }, { conversationId: idB, workspace: 'C:\\B' },
  ]);
  const ui = card(backend.handler);
  await ui.open(panelResult);
  await ui.click('scope-conversation');
  ui.element('conversation-id').value = idA;
  await ui.click('conversation-load');
  ui.element('conversation-engine').value = 'claude';
  ui.element('conversation-engine').listeners.change();
  ui.element('conversation-paused').checked = true;
  ui.element('conversation-paused').listeners.change();
  ui.element('conversation-id').value = idB;
  await ui.click('conversation-load');
  await settleUi();
  const writes = backend.calls.filter(c => c.name === 'opencode_conversation' && c.args.action === 'save');
  assert.equal(writes.length, 2);
  assert.ok(writes.every(({ args }) => args.conversationId === idA && args.workspace === 'C:\\A'));
  assert.equal(backend.records.get(idA).overrides.engine, 'claude');
  assert.equal(backend.records.get(idA).overrides.paused, true);
  assert.equal(ui.element('conversation-id').value, idB);
  assert.equal(backend.records.get(idB).overrides.paused, null);
  assert.equal(Boolean(ui.element('conversation-paused').checked), false);
  await ui.teardown();
});

test('会话侧栏自动保存、UUID 输入不隐藏、OpenCode 刷新保留选择并清理残留', async () => {
  const idA = '11111111-1111-4111-8111-111111111111';
  const idB = '22222222-2222-4222-8222-222222222222';
  const backend = conversationBackend([
    { conversationId: idA, workspace: 'C:\\项目A', title: 'A 官方标题', updatedAt: 5000 },
    { conversationId: idB, workspace: 'C:\\项目B', title: 'B 官方标题', alias: '别名B', updatedAt: 4000,
      overrides: { engine: 'dsh', dshModel: 'magpie/auto/b' } },
  ]);
  const ui = card(backend.handler);
  await ui.open(panelResult);
  await ui.click('scope-conversation');
  const list = ui.element('conversation-list');
  assert.equal(list.items.length, 2);
  assert.match(textOf(list.items[0]), /A 官方标题/);
  assert.match(textOf(list.items[0]), /最近活跃/);
  assert.equal(list.items[0].dataset.conversationId, idA);
  assert.match(textOf(list.items[1]), /别名B/);

  ui.element('conversation-id').value = idA;
  await ui.click('conversation-load');
  assert.equal(ui.element('conversation-editor').hidden, false);
  assert.match(ui.element('conversation-workspace').textContent, /项目A/);

  ui.element('conversation-id').value = idA.slice(0, 5);
  ui.element('conversation-id').listeners.input();
  assert.equal(ui.element('conversation-editor').hidden, false);
  assert.match(ui.element('conversation-workspace').textContent, /项目A/);
  ui.element('conversation-id').value = idA;

  ui.element('conversation-opencode-refresh').listeners.click();
  await flush();
  const refreshCalls = backend.calls.filter((call) => call.name === 'opencode_list_models' && call.args.refresh === true);
  assert.equal(refreshCalls.length, 1);
  assert.equal(ui.element('conversation-model').value, '@inherit');

  ui.element('conversation-model').value = 'demo/a';
  ui.element('conversation-model').listeners.change();
  await flush();
  ui.element('conversation-variant').value = 'max';
  ui.element('conversation-variant').listeners.change();
  await flush();
  assert.equal(backend.records.get(idA).overrides.model, 'demo/a#max');
  ui.element('conversation-opencode-refresh').listeners.click();
  await flush();
  assert.equal(ui.element('conversation-model').value, 'demo/a');
  assert.equal(ui.element('conversation-variant').value, 'max');

  ui.element('conversation-paused').checked = true;
  ui.element('conversation-paused').listeners.change();
  await flush();
  assert.equal(backend.records.get(idA).overrides.paused, true);
  assert.match(ui.element('conversation-effective').textContent, /当前已暂停/);

  ui.element('conversation-output-inherit').checked = false;
  ui.element('conversation-output-inherit').listeners.change();
  await flush();
  assert.equal(backend.records.get(idA).overrides.outputDirectory, '');
  ui.element('conversation-output').value = 'A 产物';
  ui.element('conversation-output').listeners.blur();
  await flush();
  assert.equal(backend.records.get(idA).overrides.outputDirectory, 'A 产物');

  ui.element('conversation-output-tokens').value = '50000';
  ui.element('conversation-output-tokens').listeners.input();
  ui.element('conversation-output-tokens').listeners.blur();
  await flush();
  assert.equal(backend.records.get(idA).overrides.opencodeMaxOutputTokens, 50000);
  assert.equal(backend.records.get(idA).overrides.dshMaxOutputTokens, null);

  ui.element('conversation-engine').value = 'dsh';
  ui.element('conversation-engine').listeners.change();
  await flush();
  assert.equal(backend.records.get(idA).overrides.engine, 'dsh');
  ui.element('conversation-output-tokens').value = '60000';
  ui.element('conversation-output-tokens').listeners.input();
  ui.element('conversation-output-tokens').listeners.blur();
  await flush();
  assert.equal(backend.records.get(idA).overrides.dshMaxOutputTokens, 60000);

  ui.element('conversation-alias').value = '  新别名  ';
  ui.element('conversation-alias').listeners.blur();
  await flush();
  assert.equal(backend.records.get(idA).alias, '新别名');
  assert.match(textOf(ui.element('conversation-list')), /新别名/);

  ui.click('conversation-reset');
  await flush();
  assert.equal(backend.records.get(idA).overrides.engine, null);
  assert.equal(backend.records.get(idA).alias, '新别名');
  assert.equal(ui.element('conversation-engine').value, '');
  assert.equal(ui.element('conversation-alias').value, '新别名');

  ui.element('conversation-search').value = 'B';
  ui.element('conversation-search').listeners.input();
  assert.equal(ui.element('conversation-list').items.length, 1);
  assert.match(textOf(ui.element('conversation-list')), /别名B/);
  ui.element('conversation-search').value = '';
  ui.element('conversation-search').listeners.input();
  ui.element('conversation-filter').value = 'saved';
  ui.element('conversation-filter').listeners.change();
  assert.equal(ui.element('conversation-list').items.length, 1);
  assert.match(textOf(ui.element('conversation-list')), /别名B/);
  ui.element('conversation-filter').value = 'all';
  ui.element('conversation-filter').listeners.change();
  ui.element('conversation-workspace-filter').value = 'C:\\项目B';
  ui.element('conversation-workspace-filter').listeners.change();
  assert.equal(ui.element('conversation-list').items.length, 1);
  assert.match(textOf(ui.element('conversation-list')), /别名B/);
  ui.element('conversation-workspace-filter').value = '';
  ui.element('conversation-workspace-filter').listeners.change();

  const cardB = ui.element('conversation-list').items.find((item) => item.dataset.conversationId === idB);
  await cardB.listeners.click();
  assert.equal(ui.element('conversation-target-title').textContent, '别名B');
  assert.equal(ui.element('conversation-picker').open, false);
  await ui.click('conversation-reset');
  await settleUi();
  assert.equal(backend.records.get(idB).overrides.engine, null);
  assert.equal(backend.records.get(idB).alias, '别名B');

  await ui.click('conversation-prune-archived');
  assert.ok(backend.calls.some((call) => call.name === 'opencode_conversation' && call.args.action === 'prune_archived'));
  await ui.teardown();
});

test('切换会话前清空旧工作区/标题/别名，失败不串台', async () => {
  const idA = '33333333-3333-4333-8333-333333333333';
  const idB = '44444444-4444-4444-8444-444444444444';
  let releaseB;
  const backend = conversationBackend([
    { conversationId: idA, workspace: 'C:\\旧项目', title: '旧会话', alias: '旧别名', updatedAt: 100, overrides: { engine: 'dsh' } },
    { conversationId: idB, workspace: 'C:\\新项目', title: '新会话', updatedAt: 200 },
  ]);
  const baseHandler = backend.handler;
  const ui = card((name, args) => {
    if (name === 'opencode_conversation' && args.action === 'read' && args.conversationId === idB) {
      return new Promise((resolve) => {
        releaseB = () => resolve(baseHandler(name, args));
      });
    }
    return baseHandler(name, args);
  });
  await ui.open(panelResult);
  await ui.click('scope-conversation');
  ui.element('conversation-id').value = idA;
  await ui.click('conversation-load');
  assert.match(ui.element('conversation-workspace').textContent, /旧项目/);
  assert.equal(ui.element('conversation-alias').value, '旧别名');
  assert.equal(ui.element('conversation-editor').hidden, false);

  ui.element('conversation-id').value = idB;
  const pending = ui.element('conversation-load').listeners.click();
  await flush();
  assert.equal(ui.element('conversation-editor').hidden, true);
  assert.equal(backend.calls.filter((call) => call.name === 'opencode_conversation' && call.args.action === 'save').length, 0);
  releaseB();
  await pending;
  await flush();
  assert.equal(ui.element('conversation-editor').hidden, false);
  assert.match(ui.element('conversation-workspace').textContent, /新项目/);
  assert.equal(ui.element('conversation-alias').value, '');
  assert.equal(ui.element('conversation-id').value, idB);

  const idFail = '55555555-5555-4555-8555-555555555555';
  const failing = card((name, args) => {
    if (name === 'opencode_conversation' && args.action === 'read' && args.conversationId === idFail) throw new Error('读取失败');
    return backend.handler(name, args);
  });
  await failing.open(panelResult);
  await failing.click('scope-conversation');
  failing.element('conversation-id').value = idA;
  await failing.click('conversation-load');
  failing.element('conversation-id').value = idFail;
  await failing.click('conversation-load');
  assert.equal(failing.element('conversation-editor').hidden, true);
  assert.match(failing.element('conversation-note').textContent, /读取失败/);
  await ui.teardown();
  await failing.teardown();
});

test('全局开关与项目配置变更后静默重读当前会话的权威状态', async () => {
  const idA = '66666666-6666-4666-8666-666666666666';
  const backend = conversationBackend([
    { conversationId: idA, workspace: 'C:\\项目A', title: '同步会话', updatedAt: 100 },
  ]);
  const ui = card(backend.handler);
  await ui.open(panelResult);
  await ui.click('scope-conversation');
  ui.element('conversation-id').value = idA;
  await ui.click('conversation-load');
  assert.match(ui.element('conversation-effective').textContent, /当前生效/);
  const readsBefore = backend.calls.filter((call) => call.name === 'opencode_conversation' && call.args.action === 'read').length;

  ui.element('auto-execute').checked = false;
  await ui.element('auto-execute').listeners.change();
  await flush();
  assert.ok(backend.calls.filter((call) => call.name === 'opencode_conversation' && call.args.action === 'read').length > readsBefore);
  assert.match(ui.element('conversation-effective').textContent, /当前已暂停/);

  ui.element('auto-execute').checked = true;
  await ui.element('auto-execute').listeners.change();
  await flush();
  assert.match(ui.element('conversation-effective').textContent, /当前生效/);

  ui.click('scope-project');
  ui.element('project-path').value = 'C:\\项目A';
  await ui.click('project-load');
  const beforeProjectReads = backend.calls.filter((call) => call.name === 'opencode_conversation' && call.args.action === 'read').length;
  await ui.click('project-save');
  await flush();
  assert.ok(backend.calls.filter((call) => call.name === 'opencode_conversation' && call.args.action === 'read').length > beforeProjectReads);
  await ui.teardown();
});

test('opencode_session_config 内联确认卡片：待确认不写盘、确认应用、撤销、取消与直接打开只读', async () => {
  const conversationId = '77777777-7777-4777-8777-777777777777';
  const token = '88888888-8888-4888-8888-888888888888';
  const backend = conversationBackend([
    { conversationId, workspace: 'C:\\项目A', title: '会话卡片', updatedAt: 100,
      overrides: { engine: 'opencode', model: 'demo/a#max' } },
  ]);
  const calls = [];
  const ui = card((name, args) => {
    calls.push({ name, args });
    return backend.handler(name, args);
  });
  const conversation = backend.stateFor(conversationId);
  const proposed = { engine: 'claude', claudeModel: 'opus', claudeEffort: 'high', paused: true, alias: '建议别名' };
  const payload = { sessionToken: token, conversation, proposedOverrides: proposed, language: 'zh-CN', pluginVersion: '5.2.0' };
  await ui.open({
    structuredContent: payload,
    _meta: { opencodeSessionConfig: { sessionToken: token, conversationId }, uiLanguage: 'zh-CN' },
  });
  assert.equal(ui.element('session-config-view').hidden, false);
  assert.match(ui.element('session-config-badge').textContent, /待确认 · 尚未生效/);
  assert.equal(ui.element('session-config-proposal').hidden, false);
  assert.doesNotMatch(template, /id="session-(?:config-editor|config-autosave-hint|engine|paused|reset)"/);
  assert.match(textOf(ui.element('session-config-changes')), /OpenCode → Claude Code|→ Claude Code/);
  assert.match(textOf(ui.element('session-config-changes')), /建议别名/);
  assert.match(textOf(ui.element('session-config-changes')), /opus/);
  assert.match(ui.element('session-effective').textContent, /OpenCode/);
  await flush();
  assert.equal(calls.filter((call) => call.name === 'opencode_conversation' && call.args.action === 'save').length, 0);
  assert.equal(backend.records.get(conversationId).overrides.engine, 'opencode');

  await ui.click('session-config-cancel');
  assert.equal(ui.element('session-config-proposal').hidden, true);
  assert.equal(ui.element('session-config-badge').textContent, '只读');
  assert.ok(ui.element('session-config-workspace').textContent.includes(conversationId));
  assert.match(ui.element('session-effective').textContent, /OpenCode/);
  assert.match(ui.element('session-note').textContent, /已取消/);
  assert.equal(calls.filter((call) => call.name === 'opencode_conversation' && call.args.action === 'save').length, 0);

  await ui.open({
    structuredContent: { ...payload, conversation: backend.stateFor(conversationId) },
    _meta: { opencodeSessionConfig: { sessionToken: token, conversationId }, uiLanguage: 'zh-CN' },
  });
  backend.records.get(conversationId).overrides.model = 'demo/b';
  await ui.click('session-config-apply');
  await flush();
  const saves = calls.filter((call) => call.name === 'opencode_conversation' && call.args.action === 'save');
  assert.equal(saves.length, 1);
  assert.equal(saves[0].args.sessionToken, token);
  assert.equal(saves[0].args.overrides.engine, 'claude');
  assert.equal(saves[0].args.overrides.claudeModel, 'opus');
  assert.equal(saves[0].args.overrides.model, undefined);
  assert.equal(backend.records.get(conversationId).overrides.model, 'demo/b');
  assert.equal(saves[0].args.overrides.paused, true);
  assert.equal(saves[0].args.alias, '建议别名');
  assert.equal(ui.element('session-config-proposal').hidden, true);
  assert.equal(ui.element('session-config-badge').textContent, '已生效');
  assert.match(ui.element('session-effective').textContent, /Claude Code/);
  assert.equal(ui.element('session-undo').hidden, false);
  assert.equal(backend.records.get(conversationId).overrides.engine, 'claude');

  await ui.click('session-undo');
  await flush();
  const afterUndo = calls.filter((call) => call.name === 'opencode_conversation' && call.args.action === 'save');
  assert.equal(afterUndo.length, 2);
  assert.equal(afterUndo[1].args.overrides.engine, 'opencode');
  assert.equal(afterUndo[1].args.overrides.model, undefined);
  assert.equal(backend.records.get(conversationId).overrides.model, 'demo/b');
  assert.equal(afterUndo[1].args.alias, '');
  assert.equal(ui.element('session-undo').hidden, true);
  assert.match(ui.element('session-effective').textContent, /OpenCode/);
  assert.equal(backend.records.get(conversationId).overrides.engine, 'opencode');

  await ui.open({
    structuredContent: { sessionToken: token, conversation: backend.stateFor(conversationId),
      proposedOverrides: null, language: 'zh-CN', pluginVersion: '5.2.0' },
    _meta: { opencodeSessionConfig: { sessionToken: token, conversationId }, uiLanguage: 'zh-CN' },
  });
  assert.equal(ui.element('session-config-proposal').hidden, true);
  assert.equal(ui.element('session-config-badge').textContent, '只读');
  await ui.click('session-config-apply');
  await ui.click('session-undo');
  assert.equal(calls.filter(c => c.name === 'opencode_conversation' && c.args.action === 'save').length, 2);
  await ui.teardown();
});

test('内联确认卡变更列表本地化 engine、paused 与 outputDirectory 键名', async () => {
  const conversationId = '99999999-9999-4999-8999-999999999999';
  const token = '88888888-8888-4888-8888-888888888888';
  const backend = conversationBackend([
    { conversationId, workspace: 'C:\\项目A', title: '本地化卡片', updatedAt: 100,
      overrides: { engine: 'opencode', paused: false, outputDirectory: 'old-out' } },
  ]);
  const ui = card(backend.handler);
  const conversation = backend.stateFor(conversationId);
  const proposed = { engine: 'claude', paused: true, outputDirectory: 'new-out' };
  for (const [language, labels] of [
    ['zh-CN', ['执行引擎', '暂停本会话委托', '会话产物目录']],
    ['en', ['Engine', 'Pause conversation', 'Output folder']],
  ]) {
    await ui.open({
      structuredContent: { sessionToken: token, conversation, proposedOverrides: proposed, language, pluginVersion: '5.2.0' },
      _meta: { opencodeSessionConfig: { sessionToken: token, conversationId }, uiLanguage: language },
    });
    const changes = ui.element('session-config-changes');
    const text = textOf(changes);
    for (const label of labels) assert.ok(text.includes(label), label);
    for (const raw of ['engine', 'paused', 'outputDirectory']) {
      assert.equal(text.includes(raw), false, raw);
    }
    assert.deepEqual(changes.items.map((item) => item.items?.[0]?.textContent), labels);
  }
  await ui.teardown();
});

test('卡片模板包含所有绑定控件，安装包内嵌脚本语法正确', () => {
  const html = fs.readFileSync(path.join(plugin, packaged ? 'bundle' : 'src', 'card.html'), 'utf8');
  const source = fs.readFileSync(path.join(project, 'src/card.mjs'), 'utf8');
  for (const [, id] of source.matchAll(/getElementById\('([^']+)'\)/g)) {
    assert.equal(html.split('id="' + id + '"').length, 2, id);
  }
  if (packaged) {
    const script = html.match(/<script>([\s\S]+)<\/script>/)[1];
    assert.doesNotMatch(script, /EMBED_BUNDLE/);
    assert.match(script, /refresh-run/);
    new vm.Script(script);
  }
});

async function settleUi() {
  for (let index = 0; index < 8; index++) await flush();
}

test('侧栏命名预设一键应用到会话与全局、粘性回落警告和管理 CRUD', async () => {
  const idA = '11111111-1111-4111-8111-111111111111';
  const pClaude = 'bbbbbbbb-bbbb-4bbb-8bbb-000000000001';
  const pMissing = 'bbbbbbbb-bbbb-4bbb-8bbb-000000000002';
  const pGood = 'bbbbbbbb-bbbb-4bbb-8bbb-000000000003';
  const backend = conversationBackend([
    { conversationId: idA, workspace: 'C:\\项目A', title: 'A 会话', updatedAt: 5000 },
  ], undefined, {
    presets: [
      { id: pClaude, name: 'Claude 高推理', engine: 'claude', claudeModel: 'opus', claudeEffort: 'high', maxOutputTokens: 64000, updatedAt: 1 },
      { id: pMissing, name: '失效预设', engine: 'opencode', model: 'demo/gone#max', maxOutputTokens: null, updatedAt: 2 },
      { id: pGood, name: 'OpenCode 极速', engine: 'opencode', model: 'demo/b', maxOutputTokens: 32000, updatedAt: 3 },
    ],
  });
  const ui = card(backend.handler);
  await ui.open(panelResult);
  await ui.click('scope-conversation');
  await settleUi();
  ui.element('conversation-id').value = idA;
  await ui.click('conversation-load');
  await settleUi();
  assert.notEqual(ui.element('conversation-presets').hidden, true);
  assert.equal(ui.element('conversation-preset-select').items.length, 4);
  assert.equal(ui.element('conversation-preset-apply').disabled, true);

  ui.element('conversation-preset-select').value = pMissing;
  ui.element('conversation-preset-select').listeners.change();
  await ui.click('conversation-preset-apply');
  await settleUi();
  assert.match(ui.element('conversation-preset-note').textContent, /demo\/gone/);
  assert.match(ui.element('conversation-preset-note').textContent, /保留/);
  assert.equal(backend.records.get(idA).overrides.engine, null);
  assert.equal(backend.calls.filter((call) => call.name === 'opencode_conversation' && call.args.action === 'save').length, 0);

  ui.element('conversation-preset-select').value = pClaude;
  ui.element('conversation-preset-select').listeners.change();
  await ui.click('conversation-preset-apply');
  await settleUi();
  const overrides = backend.records.get(idA).overrides;
  assert.equal(overrides.engine, 'claude');
  assert.equal(overrides.claudeModel, 'opus');
  assert.equal(overrides.claudeEffort, 'high');
  assert.equal(overrides.claudeMaxOutputTokens, 64000);
  assert.match(ui.element('conversation-preset-note').textContent, /已应用到本会话/);

  ui.element('conversation-preset-select').value = pGood;
  ui.element('conversation-preset-select').listeners.change();
  await ui.click('conversation-preset-apply-global');
  await settleUi();
  const globalCall = backend.calls.filter((call) => call.name === 'opencode_switch' && call.args.model === 'demo/b');
  assert.equal(globalCall.length, 1);
  assert.equal(globalCall[0].args.engine, 'opencode');
  assert.equal(globalCall[0].args.opencodeMaxOutputTokens, 32000);
  assert.equal(backend.inherited.model, 'demo/b');
  assert.equal(backend.inherited.opencodeMaxOutputTokens, 32000);
  assert.match(ui.element('conversation-preset-note').textContent, /已应用到全局/);

  ui.element('conversation-preset-manager').open = true;
  ui.element('conversation-preset-name').value = '新预设';
  await ui.click('conversation-preset-create');
  await settleUi();
  const createdCall = backend.calls.filter((call) => call.name === 'opencode_preset' && call.args.action === 'create').at(-1);
  assert.equal(createdCall.args.name, '新预设');
  assert.equal(createdCall.args.engine, 'claude');
  const createdId = ui.element('conversation-preset-select').value;
  assert.ok(createdId);
  assert.equal(ui.element('conversation-preset-name').value, '新预设');
  assert.match(ui.element('conversation-preset-note').textContent, /已保存预设/);

  ui.element('conversation-preset-name').value = '改名预设';
  await ui.click('conversation-preset-rename');
  await settleUi();
  const renameCall = backend.calls.filter((call) => call.name === 'opencode_preset' && call.args.action === 'update').at(-1);
  assert.equal(renameCall.args.id, createdId);
  assert.equal(renameCall.args.name, '改名预设');
  assert.match(ui.element('conversation-preset-note').textContent, /已重命名预设/);

  ui.element('conversation-engine').value = 'opencode';
  ui.element('conversation-engine').listeners.change();
  await settleUi();
  ui.element('conversation-model').value = 'demo/b';
  ui.element('conversation-model').listeners.change();
  await settleUi();
  await ui.click('conversation-preset-update');
  await settleUi();
  const updateCall = backend.calls.filter((call) => call.name === 'opencode_preset' && call.args.action === 'update').at(-1);
  assert.equal(updateCall.args.id, createdId);
  assert.equal(updateCall.args.engine, 'opencode');
  assert.equal(updateCall.args.model, 'demo/b');
  assert.match(ui.element('conversation-preset-note').textContent, /已更新预设/);

  await ui.click('conversation-preset-delete');
  await settleUi();
  assert.match(ui.element('conversation-preset-note').textContent, /已删除预设/);
  assert.equal(backend.calls.filter((call) => call.name === 'opencode_preset' && call.args.action === 'remove').length, 1);
  await ui.teardown();
});

test('内联会话配置卡命名预设先预览再确认、粘性回落与待确认来源预设', async () => {
  const conversationId = 'cccccccc-cccc-4ccc-8ccc-000000000001';
  const token = '88888888-8888-4888-8888-888888888888';
  const pClaude = 'dddddddd-dddd-4ddd-8ddd-000000000001';
  const pMissing = 'dddddddd-dddd-4ddd-8ddd-000000000002';
  const presets = [
    { id: pClaude, name: 'Claude 高推理', engine: 'claude', claudeModel: 'opus', claudeEffort: 'high', maxOutputTokens: 64000, updatedAt: 1 },
    { id: pMissing, name: '失效预设', engine: 'opencode', model: 'demo/gone#max', maxOutputTokens: null, updatedAt: 2 },
  ];
  const backend = conversationBackend([
    { conversationId, workspace: 'C:\\项目C', title: '内联会话', updatedAt: 100,
      overrides: { engine: 'opencode', model: 'demo/a' } },
  ], undefined, { presets });
  const ui = card(backend.handler);
  const payload = {
    sessionToken: token, conversation: backend.stateFor(conversationId), proposedOverrides: null,
    presets, language: 'zh-CN', pluginVersion: '5.2.0',
  };
  await ui.open({
    structuredContent: payload,
    _meta: { opencodeSessionConfig: { sessionToken: token, conversationId }, uiLanguage: 'zh-CN' },
  });
  await settleUi();
  assert.equal(ui.element('session-presets').hidden, false);
  assert.equal(ui.element('session-preset-select').items.length, 3);

  ui.element('session-preset-select').value = pMissing;
  ui.element('session-preset-select').listeners.change();
  await ui.click('session-preset-apply');
  await settleUi();
  assert.match(ui.element('session-preset-note').textContent, /demo\/gone/);
  assert.match(ui.element('session-preset-note').textContent, /保留/);
  assert.equal(backend.records.get(conversationId).overrides.engine, 'opencode');
  assert.equal(backend.records.get(conversationId).overrides.model, 'demo/a');
  assert.equal(backend.calls.filter((call) => call.name === 'opencode_conversation' && call.args.action === 'save').length, 0);

  ui.element('session-preset-select').value = pClaude;
  ui.element('session-preset-select').listeners.change();
  await ui.click('session-preset-apply');
  await settleUi();
  assert.equal(backend.records.get(conversationId).overrides.engine, 'opencode');
  assert.equal(ui.element('session-config-apply').disabled, false);
  assert.match(ui.element('session-config-preset-source').textContent, /Claude 高推理/);
  await ui.click('session-config-apply');
  const overrides = backend.records.get(conversationId).overrides;
  assert.equal(overrides.engine, 'claude');
  assert.equal(overrides.claudeModel, 'opus');
  assert.equal(overrides.claudeEffort, 'high');
  assert.equal(overrides.claudeMaxOutputTokens, 64000);
  assert.match(ui.element('session-note').textContent, /已应用到本会话/);
  assert.match(ui.element('session-effective').textContent, /Claude Code/);

  await ui.open({
    structuredContent: {
      ...payload,
      conversation: backend.stateFor(conversationId),
      proposedOverrides: { engine: 'claude', claudeModel: 'opus', claudeEffort: 'high' },
      proposedPreset: { id: pClaude, name: 'Claude 高推理' },
    },
    _meta: { opencodeSessionConfig: { sessionToken: token, conversationId }, uiLanguage: 'zh-CN' },
  });
  await settleUi();
  assert.equal(ui.element('session-config-proposal').hidden, false);
  assert.equal(ui.element('session-config-preset-source').hidden, false);
  assert.match(ui.element('session-config-preset-source').textContent, /Claude 高推理/);
  assert.equal(ui.element('session-presets').hidden, true);
  await ui.click('session-config-cancel');
  await settleUi();
  assert.equal(ui.element('session-presets').hidden, false);
  await ui.teardown();
});

test('执行状态卡只展示配置来源，轮询时不读取会话设置或模型', async () => {
  assert.doesNotMatch(template, /id="(?:run-session-config|run-quick-settings|session-quick-|session-config-back)/);
  for (const [configSource, language, label] of [
    ['conversation', 'zh-CN', '配置来源：会话配置'],
    ['global', 'zh-CN', '配置来源：全局默认'],
    ['project', 'en', 'Config source: Project settings'],
  ]) {
    const calls = [];
    const ui = card((name) => {
      calls.push(name);
      return { ...running, engine: 'opencode', configSource, language,
        ticket: 'job', conversationId: 'eeeeeeee-eeee-4eee-8eee-000000000001' };
    });
    await ui.open();
    await ui.tick();
    assert.deepEqual(calls, ['opencode_job_status', 'opencode_job_status']);
    assert.equal(ui.element('run-config-source').textContent, label);
    assert.equal(ui.element('session-config-view').hidden, true);
    assert.equal(ui.element('status-view').hidden, false);
    assert.equal(ui.element('stop-run').hidden, false);
    await ui.teardown();
  }
});

test('任务历史按会话筛选、展示会话与配置来源并跳转会话配置', async () => {
  const idA = '12121212-1212-4121-8121-121212121212';
  const idB = '34343434-3434-4343-8343-343434343434';
  const backend = conversationBackend([
    { conversationId: idA, workspace: 'C:\\项目A', title: 'A 标题', alias: 'A 别名', updatedAt: 5000 },
    { conversationId: idB, workspace: 'C:\\项目B', title: 'B 标题', updatedAt: 4000 },
  ]);
  const itemA = {
    ticket: 'ta', createdAt: 2, workspace: 'C:\\项目A', plan: 'A 任务', engine: 'opencode', status: 'done',
    exitCode: 0, conversationId: idA, conversationTitle: 'A 别名', configSource: 'conversation',
    model: 'demo/a', logAvailable: false,
  };
  const itemB = {
    ...itemA, ticket: 'tb', createdAt: 1, workspace: 'C:\\项目B', plan: 'B 任务',
    conversationId: idB, conversationTitle: 'B 标题', configSource: 'project', model: 'demo/b',
  };
  const historyCalls = [];
  const ui = card((name, args) => {
    if (name === 'opencode_history') {
      historyCalls.push(args);
      const items = args.conversationId ? (args.conversationId === idA ? [itemA] : [itemB]) : [itemA, itemB];
      return {
        items, page: 1, pages: 1, total: items.length,
        conversations: [
          { conversationId: idA, title: 'A 别名', conversationTitle: 'A 别名' },
          { conversationId: idB, title: 'B 标题', conversationTitle: 'B 标题' },
        ],
      };
    }
    if (name === 'opencode_project') {
      return args.action === 'list' ? { projects: [{ workspace: 'C:\\项目A' }] }
        : { workspace: args.workspace, global: {}, overrides: { model: null, outputDirectory: null, paused: false }, effective: { enabled: true }, saved: false };
    }
    if (name === 'opencode_tasks') return { items: [], limit: 1 };
    if (name === 'opencode_log_policy') return { days: 30 };
    if (name === 'opencode_update') return { current: '5.2.0', channel: 'stable', automatic: true };
    if (name === 'opencode_list_models') return { models: ['demo/a', 'demo/b'], variants: {} };
    return backend.handler(name, args);
  });
  await ui.open(panelResult);
  await settleUi();
  await ui.click('nav-history');
  await settleUi();
  assert.equal(ui.element('history-conversation-filter').items.length, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(historyCalls.at(-1))), { panel: 'demo', page: 1 });
  const firstRow = ui.element('history-list').items[0];
  firstRow.open = true;
  firstRow.listeners.toggle();
  assert.match(textOf(firstRow), /所属会话/);
  assert.match(textOf(firstRow), /A 别名/);
  assert.match(textOf(firstRow), /配置来源/);
  assert.match(textOf(firstRow), /会话配置/);

  ui.element('history-conversation-filter').value = idA;
  ui.element('history-conversation-filter').listeners.change();
  await settleUi();
  assert.equal(historyCalls.at(-1).conversationId, idA);
  const filteredRow = ui.element('history-list').items[0];
  assert.equal(ui.element('history-list').items.length, 1);
  assert.match(textOf(filteredRow), /A 任务/);
  filteredRow.open = true;
  filteredRow.listeners.toggle();
  const openButton = findButton(filteredRow, '打开会话配置');
  assert.ok(openButton);
  await openButton.listeners.click();
  await settleUi();
  assert.equal(ui.element('scope-conversation')['aria-pressed'], 'true');
  assert.equal(ui.element('conversation-id').value, idA);
  assert.equal(ui.element('conversation-editor').hidden, false);
  assert.match(ui.element('conversation-workspace').textContent, /项目A/);
  assert.ok(backend.calls.some((call) => call.name === 'opencode_conversation'
    && call.args.action === 'read' && call.args.conversationId === idA));
  await ui.teardown();
});

test('环境自检按会话运行、联动工作区、清空旧报告并跳转会话配置', async () => {
  const idA = '56565656-5656-4565-8565-565656565656';
  const idB = '78787878-7878-4787-8787-787878787878';
  const workspaceA = 'C:\\项目A';
  const workspaceB = 'C:\\项目B';
  const backend = conversationBackend([
    { conversationId: idA, workspace: workspaceA, title: 'A 标题', alias: 'A 会话', updatedAt: 5000 },
    { conversationId: idB, workspace: workspaceB, title: 'B 标题', updatedAt: 4000 },
  ]);
  const checkCalls = [];
  const ui = card((name, args) => {
    if (name === 'opencode_project') {
      return args.action === 'list' ? { projects: [{ workspace: workspaceA }] }
        : { workspace: args.workspace, global: {}, overrides: { model: null, outputDirectory: null, paused: false }, effective: { enabled: true }, saved: false };
    }
    if (name === 'opencode_self_check') {
      checkCalls.push(args);
      return {
        checkedAt: Date.now(), engine: 'opencode',
        ...(args.conversationId ? { conversation: { conversationId: args.conversationId, title: 'A 会话', workspace: workspaceA } } : {}),
        checks: [{ id: 'models', title: '执行模型', status: 'error', message: '当前模型未在列表中。',
          navigate: 'models', guide: '刷新模型列表' }],
      };
    }
    if (name === 'opencode_tasks') return { items: [], limit: 1 };
    if (name === 'opencode_log_policy') return { days: 30 };
    if (name === 'opencode_update') return { current: '5.2.0', channel: 'stable', automatic: true };
    if (name === 'opencode_list_models') return { models: ['demo/a', 'demo/b'], variants: {} };
    return backend.handler(name, args);
  });
  await ui.open(panelResult);
  await settleUi();
  await ui.click('nav-diagnostics');
  await settleUi();
  assert.equal(ui.element('check-conversation').items.length, 3);
  await ui.click('run-check');
  await settleUi();
  assert.equal(checkCalls.at(-1).conversationId, undefined);
  assert.ok(ui.element('check-list').items.length > 0);
  assert.match(ui.element('check-feedback').textContent, /全局/);

  ui.element('check-conversation').value = idA;
  ui.element('check-conversation').listeners.change();
  assert.equal(ui.element('check-workspace').value, workspaceA);
  assert.equal(ui.element('check-list').items.length, 0);
  await ui.click('run-check');
  await settleUi();
  assert.equal(checkCalls.at(-1).conversationId, idA);
  assert.equal(checkCalls.at(-1).workspace, workspaceA);
  assert.match(ui.element('check-feedback').textContent, /会话 · A 会话 · OpenCode/);
  const navButton = findButton(ui.element('check-list'), '刷新并选择模型');
  assert.ok(navButton);
  await navButton.listeners.click();
  await settleUi();
  assert.equal(ui.element('scope-conversation')['aria-pressed'], 'true');
  assert.equal(ui.element('conversation-id').value, idA);
  assert.equal(ui.element('conversation-editor').hidden, false);
  assert.match(ui.element('conversation-workspace').textContent, /项目A/);
  await ui.teardown();
});

test('面板仅按明确的会话编号定位，无编号的侧栏不猜测最近活跃会话', async () => {
  const idA = '9a9a9a9a-9a9a-49a9-89a9-9a9a9a9a9a9a';
  const idB = '8b8b8b8b-8b8b-48b8-88b8-8b8b8b8b8b8b';
  const backend = conversationBackend([
    { conversationId: idA, workspace: 'C:\\项目A', title: '较旧会话', updatedAt: 1000 },
    { conversationId: idB, workspace: 'C:\\项目B', title: '最近会话', updatedAt: 5000 },
  ]);
  const ui = card(backend.handler);
  await ui.open({ _meta: { opencodePanel: 'demo', focusConversationId: idA, focusWorkspace: 'C:\\项目A' } });
  await settleUi();
  assert.equal(ui.element('scope-conversation')['aria-pressed'], 'true');
  assert.equal(ui.element('conversation-id').value, idA);
  assert.equal(ui.element('conversation-editor').hidden, false);
  assert.match(ui.element('conversation-workspace').textContent, /项目A/);
  assert.equal(ui.element('conversation-list').items[0].dataset.conversationId, idB);
  assert.match(textOf(ui.element('conversation-list').items[0]), /最近活跃/);
  await ui.teardown();

  const auxUi = card(backend.handler, { hostContext: { entrypoint: 'aux_pane' } });
  await auxUi.open({ _meta: { opencodePanel: 'demo' } });
  await settleUi();
  assert.equal(auxUi.element('scope-conversation')['aria-pressed'], 'true');
  assert.equal(auxUi.element('conversation-id').value, '');
  assert.equal(auxUi.element('conversation-editor').hidden, true);
  assert.equal(auxUi.element('conversation-picker').open, true);
  assert.equal(auxUi.element('conversation-engine').disabled, true);
  assert.ok(!backend.calls.some(c => c.args.action === 'read' && c.args.conversationId === idB));
  assert.match(auxUi.element('conversation-target-meta').textContent, /\/bridge-session/);
  await auxUi.element('conversation-list').items[0].listeners.click();
  assert.equal(auxUi.element('conversation-id').value, idB);
  assert.equal(auxUi.element('conversation-target-kind').textContent, '已选会话');
  assert.equal(auxUi.element('conversation-target-title').textContent, '最近会话');
  assert.equal(auxUi.element('conversation-picker').open, false);
  await auxUi.teardown();

  const globalUi = card(backend.handler);
  await globalUi.open({ _meta: { opencodePanel: 'demo' } });
  await settleUi();
  assert.equal(globalUi.element('scope-conversation')['aria-pressed'], 'false');
  assert.equal(globalUi.element('global-settings').hidden, false);
  assert.equal(globalUi.element('conversation-settings').hidden, true);
  await globalUi.teardown();
});

test('同名同工作区的两个面板交叉修改，只写各自的会话，最近活跃顺序不影响目标', async () => {
  const a = '11111111-1111-4111-8111-111111111111';
  const b = '11111111-2222-4222-8222-222222222222';
  const backend = conversationBackend([a, b].map((conversationId, i) => ({
    conversationId, title: '同名会话', workspace: 'C:/same', updatedAt: i + 10,
  })));
  const left = card(backend.handler);
  const right = card(backend.handler, { hostContext: { entrypoint: 'aux_pane', conversationId: b } });
  await Promise.all([left.open({ _meta: { opencodePanel: 'left', focusConversationId: a } }),
    right.open({ _meta: { opencodePanel: 'right' } })]);
  await settleUi();
  for (const [ui, id] of [[left, a], [right, b]]) {
    assert.equal(ui.element('conversation-target-kind').textContent, '当前会话');
    assert.ok(ui.element('conversation-target-meta').textContent.includes(id.slice(0, 8) + '…' + id.slice(-4)));
    assert.ok(ui.element('conversation-target-meta').title.includes(id));
    assert.equal(ui.element('conversation-picker').open, false);
  }
  left.element('conversation-engine').listeners.change({ target: { value: 'claude' } });
  right.element('conversation-engine').listeners.change({ target: { value: 'dsh' } });
  left.element('conversation-paused').checked = true;
  left.element('conversation-paused').listeners.change();
  await settleUi();
  await right.click('conversation-refresh');
  assert.equal(right.element('conversation-id').value, b);
  assert.equal(backend.records.get(a).overrides.engine, 'claude');
  assert.equal(backend.records.get(a).overrides.paused, true);
  assert.equal(backend.records.get(b).overrides.engine, 'dsh');
  assert.equal(backend.records.get(b).overrides.paused, null);
  const writes = backend.calls.filter(c => c.name === 'opencode_conversation' && c.args.action === 'save');
  assert.equal(writes.length, 3);
  for (const { args } of writes) assert.equal(args.conversationId, args.panel === 'left' ? a : b);
  await left.teardown();
  await right.teardown();
});

test('窗口切换丢弃旧读取结果，缺失或冲突的会话编号保持未选择', async () => {
  const a = '11111111-1111-4111-8111-111111111111';
  const b = '22222222-2222-4222-8222-222222222222';
  const backend = conversationBackend([a, b].map(conversationId => ({ conversationId, title: conversationId })));
  let finish;
  const ui = card((name, args) => {
    if (args.action === 'read' && args.conversationId === a)
      return new Promise(resolve => { finish = () => resolve(backend.stateFor(a)); });
    return backend.handler(name, args);
  }, { hostContext: { entrypoint: 'aux_pane', conversationId: a } });
  await ui.open({ _meta: { opencodePanel: 'side' } });
  await settleUi();
  ui.hostChange({ conversationId: b });
  await settleUi();
  finish();
  await settleUi();
  assert.equal(ui.element('conversation-id').value, b);
  ui.hostChange({ locale: 'en' });
  assert.equal(ui.element('conversation-id').value, b);
  ui.hostChange({ conversationId: null });
  await settleUi();
  assert.equal(ui.element('conversation-editor').hidden, true);
  assert.equal(ui.element('conversation-id').value, '');
  await ui.teardown();
  const conflict = card(backend.handler, { hostContext: { conversationId: b } });
  await conflict.open({ _meta: { opencodePanel: 'other', focusConversationId: a } });
  await settleUi();
  assert.equal(conflict.element('conversation-editor').hidden, true);
  assert.equal(conflict.element('conversation-picker').open, true);
  await conflict.teardown();
  const wrong = card((name, args) => args.action === 'read' ? backend.stateFor(b) : backend.handler(name, args));
  await wrong.open({ _meta: { opencodePanel: 'wrong', focusConversationId: a } });
  await settleUi();
  assert.equal(wrong.element('conversation-editor').hidden, true);
  assert.match(wrong.element('conversation-note').textContent, /编号不匹配/);
  await wrong.teardown();
});
