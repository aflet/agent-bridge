import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { plugin, read } from './helpers.mjs';
import { keepInlineCardsOpen } from '../src/conversation-cards.mjs';

const browser = [
  path.join(process.env.ProgramFiles || '', 'Google/Chrome/Application/chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft/Edge/Application/msedge.exe'),
].find((file) => path.isAbsolute(file) && fs.existsSync(file));

// Exercise the shipped app and its real SDK in an isolated, local MCP host.
// No tool requests leave these frames. Test both host themes in one browser.
function simulate(html, version, keepOpen) {
  const workspace = 'D:\\projects\\示例工程';
  const job = {
    ticket: 'local-demo', engine: 'dsh', plan: '检查项目构建并整理运行结果', workspace, status: 'done',
    summary: '[SUCCESS] 已完成项目检查。\n[WARNING] 本次未连接外部服务。',
    reviewOwner: 'antigravity',
    createdAt: Date.now() - 78_000, finishedAt: Date.now(), exitCode: 0, pluginVersion: version,
    activity: { steps: 4, tools: 6, events: [{ label: '检查文件完成', at: Date.now() }] },
    projectVerification: { source: 'reused', status: 'passed', message: '项目验收通过 1 项。', checks: [
      { index: 1, label: '项目独立检查', status: 'passed', message: '符合预期。' },
    ] },
    acceptance: { status: 'passed', message: '本机核对 1 项，全部通过。', checks: [
      { index: 1, label: '产物数=1', status: 'passed', message: '交付数量相符。' },
    ] },
  };
  const data = {
    opencode_switch: { enabled: true, outputDirectory: '', model: 'studio/auto/flash-preview-v1.0#max', pluginVersion: version, last: { status: 'done', exitCode: 0 } },
    opencode_log_policy: { days: 30, last: { days: 30, checkedAt: Date.now(), removed: 0 } },
    opencode_list_models: { models: ['studio/auto/flash-preview-v1.0', 'example/' + 'long-model-name'.repeat(8)],
      names: { 'studio/auto/flash-preview-v1.0': 'Flash Preview v1.0 — Studio · routing group' },
      variants: { 'studio/auto/flash-preview-v1.0': ['low', 'high', 'max', 'long-level-name'.repeat(8)] } },
    opencode_project: { projects: [{ workspace }] },
    opencode_tasks: { items: [{ ...job, status: 'running', finishedAt: null, canStop: true }], limit: 3 },
    opencode_history: { items: [job, { ...job, engine: 'opencode', ticket: 'b', status: 'failed', plan: '长标题'.repeat(30) }], page: 1, pages: 1, total: 2 },
    opencode_job_status: job,
    opencode_self_check: { checkedAt: Date.now(), engine: 'dsh', checks: [
      { title: '插件文件', status: 'ok', message: '运行版本 v' + version },
      { title: '产物目录', status: 'error', message: '目录不存在。', navigate: 'output',
        guide: '确认目录位置再创建，或选择其他目录。', link: { url: 'https://nodejs.org/en/download' },
        repair: { token: 'layout', label: '创建产物目录', detail: '仅创建目录\n' + workspace + '\\' + 'example'.repeat(12) } },
    ] },
    opencode_repair: { ok: true, message: '目录已创建。', report: { checkedAt: Date.now(), engine: 'dsh',
      checks: [{ title: '产物目录', status: 'ok', message: '目录可用。' }] } },
  };
  const frames = new Map();
  const errors = [];
  const requests = [];
  let finished = false;
  let stopRequested = false;
  addEventListener('message', ({ source, data: msg }) => {
    const info = frames.get(source);
    if (!info || !msg) return;
    const send = (extra) => source.postMessage({ jsonrpc: '2.0', ...extra }, '*');
    if (msg.method === 'ui/initialize') {
      send({ id: msg.id, result: { protocolVersion: msg.params.protocolVersion,
        hostInfo: { name: 'layout', version: '1.0.0' }, hostCapabilities: { serverTools: {}, message: { text: {} } }, hostContext: { theme: info.theme } } });
    } else if (msg.method === 'ui/message') {
      requests.push(msg.params.content[0].text);
      send({ id: msg.id, result: {} });
    } else if (msg.method === 'ui/notifications/initialized') {
      if (info.chat) send({ method: 'ui/notifications/tool-result', params: {
        content: [{ type: 'text', text: '后台任务已登记' }],
        structuredContent: { status: 'accepted', ticket: job.ticket, message: '后台任务已登记' },
      } });
      else send({ method: 'ui/notifications/tool-result', params: { content: [], _meta: { opencodePanel: 'test' } } });
    } else if (msg.method === 'tools/call') {
      if (msg.params.name === 'opencode_switch') {
        info.engine = msg.params.arguments.engine ?? info.engine ?? 'opencode';
        for (const key of ['dshEffort', 'dshTeam']) {
          if (Object.hasOwn(msg.params.arguments, key)) info[key] = msg.params.arguments[key];
        }
        send({ id: msg.id, result: { content: [], structuredContent: { ...data.opencode_switch, engine: info.engine,
          dshEffort: info.dshEffort, dshTeam: info.dshTeam } } });
        return;
      }
      if (msg.params.name === 'opencode_project' && msg.params.arguments.action === 'read') {
        send({ id: msg.id, result: { content: [], structuredContent: {
          workspace, global: { engine: info.engine, outputDirectory: '', dshEffort: info.dshEffort, dshTeam: info.dshTeam },
          overrides: { outputDirectory: null, model: null },
          effective: { engine: info.engine, enabled: true },
        } } });
        return;
      }
      if (msg.params.name === 'opencode_list_models' && info.engine === 'dsh') errors.push('unexpected model lookup');
      if (msg.params.name === 'opencode_job_stop') {
        stopRequested = msg.params.arguments.ticket === job.ticket;
        send({ id: msg.id, result: { content: [], structuredContent: { ...job, status: 'stopping',
          exitCode: null, finishedAt: null, acceptance: undefined, projectVerification: undefined, summary: '' } } });
        return;
      }
      if (!Object.hasOwn(data, msg.params.name)) errors.push(msg.params.name);
      const state = msg.params.name === 'opencode_job_status' && !finished
        ? { ...job, status: stopRequested ? 'stopping' : 'running', acceptance: undefined,
          projectVerification: undefined, summary: '', finishedAt: null, canStop: !stopRequested }
        : msg.params.name === 'opencode_job_status' && stopRequested
          ? { ...job, status: 'stopped', exitCode: null, acceptance: undefined, projectVerification: undefined,
            summary: '执行已停止。', canStop: false }
          : data[msg.params.name];
      send({ id: msg.id, result: { content: [], structuredContent: state } });
    }
  });
  function frame(width, theme, chat = false) {
    const el = document.createElement('iframe');
    el.width = width;
    el.height = chat ? 245 : 576;
    el.style.background = theme === 'dark' ? '#111317' : '#fff';
    document.body.append(el);
    frames.set(el.contentWindow, { theme, chat, el });
    const doc = el.contentDocument;
    doc.open();
    doc.write(html);
    doc.close();
    return el;
  }
  const panels = [frame(426, 'dark'), frame(320, 'light'), frame(270, 'dark')];
  const chatFrame = frame(644, 'dark', true);
  const byId = (el, id) => el.contentDocument.getElementById(id);
  const verify = (el, expected) => {
    const doc = el.contentDocument;
    if (!byId(el, expected)?.getClientRects().length) errors.push('missing ' + expected);
    if (doc.documentElement.scrollWidth > doc.documentElement.clientWidth) errors.push('overflow ' + el.width + ' ' + expected);
    if (doc.documentElement.style.colorScheme !== frames.get(el.contentWindow).theme &&
        getComputedStyle(doc.documentElement).colorScheme !== frames.get(el.contentWindow).theme)
      errors.push('theme ' + el.width);
  };
  const wait = () => new Promise((resolve) => setTimeout(resolve, 90));
  async function verifyHostCollapse() {
    const conversation = document.createElement('section');
    conversation.dataset.testid = 'conversation-view';
    const obsolete = document.createElement('aside');
    obsolete.setAttribute('data-opencode-conversation-status', '');
    document.body.append(conversation, obsolete);
    function group(toolName) {
      const wrapper = document.createElement('section');
      const toggle = document.createElement('button');
      const content = document.createElement('article');
      toggle.dataset.testid = 'worked-for-collapsible';
      toggle['__reactFiber$test'] = { alternate: { memoizedProps: { segment: { steps: [
        { metadata: { toolCall: { name: 'mcp_opencode-executor_runner_' + toolName, id: toolName } } },
      ] } } } };
      function setExpanded(expanded) {
        toggle.setAttribute('aria-expanded', String(expanded));
        if (expanded) wrapper.append(content);
        else content.remove();
      }
      toggle.addEventListener('click', () => setExpanded(!content.isConnected));
      setExpanded(false);
      wrapper.append(toggle);
      conversation.append(wrapper);
      return { content, setExpanded };
    }

    const handoff = group('opencode_execute_plan');
    const awaitResult = group('opencode_await_result');
    keepOpen(location.pathname);
    if (!handoff.content.isConnected || awaitResult.content.isConnected || obsolete.isConnected)
      errors.push('initial inline card visibility');
    await new Promise((resolve) => setTimeout(resolve, 320));
    handoff.setExpanded(false);
    await wait();
    if (!handoff.content.isConnected || awaitResult.content.isConnected || conversation.querySelectorAll('article').length !== 1)
      errors.push('inline card visibility after automatic collapse');
    globalThis.opencodeInlineCards.dispose();
    conversation.remove();
  }

  (async () => {
    const hostCollapse = verifyHostCollapse();
    for (let n = 0; n < 25 && (!panels.every((el) => byId(el, 'plugin-version').textContent) ||
        byId(chatFrame, 'last').dataset.state !== 'running'); n++) await wait();
    verify(chatFrame, 'stop-run');
    if (!byId(chatFrame, 'status-title').textContent.includes('DeepSeek Harness')) errors.push('inline engine');
    if (byId(chatFrame, 'last').dataset.state !== 'running') errors.push('inline running status');
    byId(chatFrame, 'stop-run').click();
    for (let n = 0; n < 25 && byId(chatFrame, 'last').dataset.state !== 'stopping'; n++) await wait();
    if (!stopRequested || byId(chatFrame, 'last').dataset.state !== 'stopping') errors.push('inline stop');
    finished = true;
    for (let n = 0; n < 25 && byId(chatFrame, 'last').dataset.state !== 'stopped'; n++) await wait();
    if (byId(chatFrame, 'last').dataset.state !== 'stopped' || !byId(chatFrame, 'stop-run').hidden) errors.push('inline stopped');
    for (const { el, chat } of frames.values()) {
      verify(el, chat ? 'run-result' : 'execution-model');
      if (!chat && byId(el, 'plugin-version').textContent !== 'v' + version) errors.push('version');
      if (!chat) {
        verify(el, 'auto-execute');
        verify(el, 'execution-engine');
        verify(el, 'execution-selection');
        const model = byId(el, 'execution-model');
        const label = byId(el, 'execution-selection');
        if (model.selectedOptions[0].textContent !== 'Flash Preview v1.0 — Studio · routing group · studio/auto/flash-preview-v1.0'
            || label.querySelector('.model-id').textContent !== 'studio/auto/flash-preview-v1.0'
            || label.offsetHeight > model.offsetHeight) errors.push('model identity');
        verify(el, 'execution-variant');
        if (byId(el, 'execution-variant').value !== 'max' || byId(el, 'execution-variant').disabled) errors.push('variant');
        if (byId(el, 'mode-label').textContent !== 'Orchestrator模式') errors.push('mode label');
      }
    }
    if (requests.length) errors.push('unexpected automatic review');
    if (byId(chatFrame, 'review-send') || byId(chatFrame, 'review-text')) errors.push('summary forwarding control');
    for (const el of panels) {
      const engine = byId(el, 'execution-engine');
      engine.value = 'dsh';
      engine.dispatchEvent(new Event('change'));
    }
    await wait();
    for (const el of panels) {
      verify(el, 'execution-dsh-note');
      verify(el, 'execution-dsh-effort');
      verify(el, 'execution-dsh-team-default');
      if (byId(el, 'execution-model').getClientRects().length) errors.push('visible OpenCode controls');
      const effort = byId(el, 'execution-dsh-effort');
      effort.value = 'max';
      effort.dispatchEvent(new Event('change'));
    }
    await wait();
    for (const el of panels) byId(el, 'execution-dsh-team-on').click();
    await wait();
    for (const el of panels) {
      if (byId(el, 'execution-dsh-team-on').getAttribute('aria-pressed') !== 'true') errors.push('team enable');
      byId(el, 'scope-project').click();
    }
    await wait();
    for (const el of panels) {
      verify(el, 'project-path');
      byId(el, 'project-path').value = workspace;
      byId(el, 'project-load').click();
    }
    await wait();
    for (const el of panels) {
      verify(el, 'project-engine');
      verify(el, 'project-dsh-note');
      verify(el, 'project-dsh-effort');
      verify(el, 'project-dsh-team-default');
      if (!byId(el, 'project-dsh-effort').selectedOptions[0].textContent.includes('Max') ||
          !byId(el, 'project-dsh-team-default').textContent.includes('开启')) errors.push('project Harness inheritance');
      if (!byId(el, 'project-engine').selectedOptions[0].textContent.includes('DeepSeek Harness'))
        errors.push('project inheritance');
    }
    for (const [id, expected] of [['nav-tasks', 'task-list'],
      ['nav-history', 'history-list'], ['nav-diagnostics', 'run-check']]) {
      for (const el of panels) byId(el, id).click();
      await wait();
      for (const el of panels) verify(el, expected);
    }
    for (const el of panels) byId(el, 'run-check').click();
    await wait();
    for (const el of panels) {
      const list = byId(el, 'check-list');
      list.querySelector('.check-guide').open = true;
      byId(el, 'check-help').open = true;
      list.querySelector('.check-actions button.primary').click();
      verify(el, 'check-list');
      if (!list.querySelector('.check-confirm').getClientRects().length) errors.push('missing confirmation');
    }
    await wait();
    for (const el of panels) {
      verify(el, 'check-guides');
      byId(el, 'check-list').querySelector('.check-confirm button.primary').click();
    }
    await wait();
    for (const el of panels) {
      verify(el, 'repair-feedback');
      if (!byId(el, 'check-list').textContent.includes('目录可用')) errors.push('missing repair report');
    }
    for (const [i, el] of panels.entries()) {
      byId(el, ['nav-settings', 'nav-settings', 'nav-history'][i]).click();
      byId(el, 'scope-global').click();
    }
    await wait();
    const engine = byId(panels[0], 'execution-engine');
    engine.value = 'opencode';
    engine.dispatchEvent(new Event('change'));
    await wait();
    verify(panels[0], 'execution-selection');
    if (byId(panels[0], 'execution-dsh-effort').getClientRects().length) errors.push('visible Harness controls');
    verify(panels[1], 'execution-dsh-note');
    for (const el of panels) verify(el, 'plugin-version');
    await hostCollapse;
    document.body.dataset.layout = errors.length ? errors.join(', ') : 'passed';
  })().catch((error) => { document.body.dataset.layout = error.message; });
}

test('浏览器加载打包卡片，检查会话状态、停止、自动收起恢复和面板布局', { skip: !browser && '需要本机 Chrome 或 Edge' }, async () => {
  const html = fs.readFileSync(path.join(plugin, 'bundle/card.html'), 'utf8');
  assert.doesNotMatch(html, /EMBED_STYLES|EMBED_BUNDLE/);
  const { version } = read(path.join(plugin, 'plugin.json'));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'executor-layout-'));
  try {
    const fixture = path.join(directory, 'host.html');
    const payload = JSON.stringify(html).replace(/</g, '\\u003c');
    fs.writeFileSync(fixture, '<!doctype html><meta charset="utf-8"><style>body{background:#777;display:flex;gap:12px;flex-wrap:wrap}iframe{border:0}</style>' +
      '<body><script>document.currentScript.remove();(' + simulate + ')(' + payload + ',' + JSON.stringify(version) + ', ' + keepInlineCardsOpen + ')</script>');
    const args = ['--headless', '--no-first-run', '--disable-gpu', '--disable-background-networking',
      '--disable-extensions', '--no-default-browser-check', '--user-data-dir=' + path.join(directory, 'profile'),
      '--window-size=1080,920', '--virtual-time-budget=4200', '--dump-dom', pathToFileURL(fixture).href];
    if (process.env.OPENCODE_LAYOUT_PNG) args.unshift('--screenshot=' + path.resolve(process.env.OPENCODE_LAYOUT_PNG));
    const { stdout } = await promisify(execFile)(browser, args, { windowsHide: true, timeout: 60_000, maxBuffer: 3_000_000 });
    assert.match(stdout.slice(0, 1000), /data-layout="passed"/);
  } finally {
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('executor-layout-'));
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});
