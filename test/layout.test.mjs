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
  const conversationId = '12345678-1234-4123-8123-123456789abc';
  const job = {
    ticket: 'local-demo', engine: 'dsh', plan: '检查项目构建并整理运行结果', workspace, status: 'done',
    summary: '[SUCCESS] 已完成项目检查。\n[WARNING] 本次未连接外部服务。',
    reviewOwner: 'antigravity',
    createdAt: Date.now() - 78_000, finishedAt: Date.now(), exitCode: 0, pluginVersion: version,
    activity: { steps: 4, tools: 6, events: [{ label: '检查文件完成', at: Date.now() }],
      startup: { totalMs: 39085, durations: { prepare: 1464, initialize: 36073, session: 1532, configure: 16 } },
      team: { total: 3, members: [
        { name: 'landscape', role: '海岸场景与海浪', status: 'done' },
        { name: 'lighting', role: '日夜光照', status: 'running' },
      ] } },
    projectVerification: { source: 'reused', status: 'passed', message: '项目验收通过 1 项。', checks: [
      { index: 1, label: '项目独立检查', status: 'passed', message: '符合预期。' },
    ] },
    acceptance: { status: 'passed', message: '本机核对 1 项，全部通过。', checks: [
      { index: 1, label: '产物数=1', status: 'passed', message: '交付数量相符。' },
    ] },
  };
  const credentialInfo = { id: 'credential', title: 'Harness 模型凭据', status: 'info',
    message: 'magpie/auto/deepseek-v4.1-flash · 已检测到 Harness 凭据管理服务，无法在本机确认凭据有效性。若模型可以正常执行，则无需处理。',
    guide: '自检不读取托管密钥，也不连接模型。' };
  const data = {
    opencode_switch: { enabled: true, outputDirectory: '', model: 'studio/auto/flash-preview-v1.0#max', pluginVersion: version,
      claudeMaxOutputTokens: 128000, dshMaxOutputTokens: 128000, opencodeMaxOutputTokens: 128000, last: { status: 'done', exitCode: 0 } },
    opencode_log_policy: { days: 30, last: { days: 30, checkedAt: Date.now(), removed: 0 } },
    opencode_list_models: { models: ['studio/auto/flash-preview-v1.0', 'example/' + 'long-model-name'.repeat(8)],
      names: { 'studio/auto/flash-preview-v1.0': 'Flash Preview v1.0 — Studio · routing group' },
      variants: { 'studio/auto/flash-preview-v1.0': ['low', 'high', 'max', 'long-level-name'.repeat(8)] } },
    opencode_project: { projects: [{ workspace }] },
    opencode_tasks: { items: [{ ...job, status: 'running', finishedAt: null, canStop: true }], limit: 3 },
    opencode_history: { items: [job, { ...job, engine: 'opencode', ticket: 'b', status: 'failed', plan: '长标题'.repeat(30),
      summary: '', exitCode: 1, acceptance: undefined, canRetry: true, retryEngine: 'dsh' }], page: 1, pages: 1, total: 2 },
    opencode_job_status: job,
    opencode_self_check: { checkedAt: Date.now(), engine: 'dsh', checks: [
      { title: '插件文件', status: 'ok', message: '运行版本 v' + version },
      { title: '产物目录', status: 'error', message: '目录不存在。', navigate: 'output',
        guide: '确认目录位置再创建，或选择其他目录。', link: { url: 'https://nodejs.org/en/download' },
        aiRepair: { token: 'guide-only', preview: '请提供目录排查建议。' },
        repair: { token: 'layout', label: '创建产物目录', detail: '仅创建目录\n' + workspace + '\\' + 'example'.repeat(12) } },
      credentialInfo,
    ] },
    opencode_repair: { ok: true, message: '目录已创建。', report: { checkedAt: Date.now(), engine: 'dsh',
      checks: [{ title: '产物目录', status: 'ok', message: '目录可用。' }, credentialInfo] } },
  };
  const frames = new Map();
  const errors = [];
  const requests = [];
  const retryTicket = 'f6d08200-0000-8000-8000-123456789012';
  const retryMessages = [];
  const releaseText = '<img> Release notes\n' + 'long-version-note'.repeat(20);
  const preview = 'The provider is unavailable. Suggest steps without requesting credentials.';
  let prepared = 0;
  let finished = false;
  let stopRequested = false;
  addEventListener('message', ({ source, data: msg }) => {
    const info = frames.get(source);
    if (!info || !msg) return;
    const send = (extra) => source.postMessage({ jsonrpc: '2.0', ...extra }, '*');
    if (msg.method === 'ui/initialize') {
      send({ id: msg.id, result: { protocolVersion: msg.params.protocolVersion,
        hostInfo: { name: 'layout', version: '1.0.0' }, hostCapabilities: { serverTools: {}, ...(info.messages && { message: { text: {} } }) }, hostContext: { theme: info.theme } } });
    } else if (msg.method === 'ui/message') {
      (info.credentialFailure ? retryMessages : requests).push(msg.params.content[0].text);
      send({ id: msg.id, result: {} });
    } else if (msg.method === 'ui/notifications/initialized') {
      if (info.chat) send({ method: 'ui/notifications/tool-result', params: {
        content: [{ type: 'text', text: '后台任务已登记' }],
        structuredContent: { status: 'accepted', ticket: job.ticket, message: '后台任务已登记' },
      } });
      else send({ method: 'ui/notifications/tool-result', params: { content: [], _meta: { opencodePanel: 'test' } } });
    } else if (msg.method === 'tools/call') {
      if (msg.params.name === 'opencode_update') {
        const { panel, action } = msg.params.arguments;
        if (info.chat || panel !== 'test' || !['auto', 'check'].includes(action)) errors.push('update scope');
        info.updates ??= [];
        info.updates.push(action);
        send({ id: msg.id, result: { content: [], structuredContent: {
          current: version, automatic: true, channel: info.preview ? 'beta' : 'stable', checkedAt: Date.now(),
          ...(info.pending ? { installed: info.preview } :
            { available: { version: info.preview || '99.0.0', notes: releaseText } }),
        } } });
        return;
      }
      if (msg.params.name === 'opencode_switch') {
        info.engine = msg.params.arguments.engine ?? info.engine ?? 'opencode';
        for (const key of ['dshModel', 'dshEffort', 'dshTeam', 'language']) {
          if (Object.hasOwn(msg.params.arguments, key)) info[key] = msg.params.arguments[key];
        }
        send({ id: msg.id, result: { content: [], structuredContent: { ...data.opencode_switch, engine: info.engine,
          language: info.language ?? 'zh-CN', dshModel: info.dshModel, dshEffort: info.dshEffort, dshTeam: info.dshTeam } } });
        return;
      }
      if (msg.params.name === 'opencode_self_check' && info.language === 'en') {
        send({ id: msg.id, result: { content: [], structuredContent: { checkedAt: Date.now(), engine: 'dsh', checks: [
          { title: 'Provider configuration', status: 'warning', message: 'Check provider access.',
            aiRepair: { token: 'preview-token', preview }, guide: 'Check your provider.',
            link: { url: 'https://opencode.ai/docs/providers/' } },
          { id: 'credential', title: 'Harness model credentials', status: 'info', message: 'Harness credential management detected.', guide: 'No action needed.' },
        ] } } });
        return;
      }
      if (msg.params.name === 'opencode_prepare_ai_repair') {
        const { panel, token, confirm } = msg.params.arguments;
        if (panel !== 'test' || token !== 'preview-token' || confirm !== true) errors.push('AI repair scope');
        prepared++;
        send({ id: msg.id, result: { content: [], structuredContent: { text: preview } } });
        return;
      }
      if (msg.params.name === 'opencode_conversation') {
        const { action, overrides } = msg.params.arguments;
        const inherited = {
          enabled: true, engine: info.engine ?? 'opencode',
          model: 'studio/auto/flash-preview-v1.0#max',
          dshModel: info.dshModel ?? null, dshEffort: info.dshEffort ?? 'low', dshTeam: info.dshTeam ?? null,
          claudeModel: info.claudeModel ?? null, claudeEffort: info.claudeEffort ?? null,
          opencodeMaxOutputTokens: 128000, dshMaxOutputTokens: 128000, claudeMaxOutputTokens: 128000,
          outputDirectory: '',
        };
        const previous = info.conversationOverrides ?? {
          engine: null, model: null, dshModel: null, dshEffort: null, dshTeam: null,
          claudeModel: null, claudeEffort: null, opencodeMaxOutputTokens: null, dshMaxOutputTokens: null,
          claudeMaxOutputTokens: null,
        };
        if (action === 'list') {
          send({ id: msg.id, result: { content: [], structuredContent: {
            conversations: [{ conversationId, workspace, title: '示例会话', updatedAt: Date.now(),
              saved: Boolean(info.conversationOverrides) }],
          } } });
          return;
        }
        if (action === 'save') info.conversationOverrides = { ...previous, ...overrides };
        if (action === 'reset') info.conversationOverrides = undefined;
        const overridesState = info.conversationOverrides ?? {
          engine: null, model: null, dshModel: null, dshEffort: null, dshTeam: null,
          claudeModel: null, claudeEffort: null, opencodeMaxOutputTokens: null, dshMaxOutputTokens: null,
          claudeMaxOutputTokens: null,
        };
        const engine = overridesState.engine || inherited.engine;
        const saved = Boolean(info.conversationOverrides);
        send({ id: msg.id, result: { content: [], structuredContent: {
          conversationId, workspace, title: '示例会话', updatedAt: Date.now(), saved,
          inherited, overrides: overridesState,
          effective: {
            enabled: inherited.enabled, engine,
            model: engine === 'opencode' ? overridesState.model ?? inherited.model : '',
            maxOutputTokens: 128000,
            ...(engine === 'dsh' && { dshEffort: overridesState.dshEffort ?? inherited.dshEffort,
              dshTeam: overridesState.dshTeam ?? inherited.dshTeam }),
            outputDirectory: '',
          },
        } } });
        return;
      }
      if (msg.params.name === 'opencode_project' && msg.params.arguments.action === 'read') {
        send({ id: msg.id, result: { content: [], structuredContent: {
          workspace, global: { ...data.opencode_switch, engine: info.engine, dshModel: info.dshModel, dshEffort: info.dshEffort, dshTeam: info.dshTeam },
          overrides: { outputDirectory: null, model: null },
          effective: { engine: info.engine, enabled: true },
        } } });
        return;
      }
      if (msg.params.name === 'opencode_list_models' && msg.params.arguments.engine === 'dsh') {
        const selected = 'magpie/auto/deepseek-v4.1-flash';
        const other = 'provider/' + 'long-model-name'.repeat(8);
        send({ id: msg.id, result: { content: [], structuredContent: {
          models: [selected, other], defaultModel: selected,
          names: { [selected]: 'DeepSeek V4.1 Flash', [other]: 'DeepSeek V4.1 Flash' },
        } } });
        return;
      }
      if (msg.params.name === 'opencode_list_models' && msg.params.arguments.engine === 'claude') {
        send({ id: msg.id, result: { content: [], structuredContent: {
          models: ['vendor/flash[1m]', 'sonnet'], currentModel: 'vendor/flash[1m]', currentEffort: 'high',
          names: { 'vendor/flash[1m]': 'DeepSeek V4.1 Flash · Long provider name' }, efforts: ['low', 'medium', 'high', 'max'],
        } } });
        return;
      }
      if (msg.params.name === 'opencode_list_models' && ['dsh', 'claude'].includes(info.engine) && !msg.params.arguments.workspace) errors.push('unexpected OpenCode lookup');
      if (info.credentialFailure && (msg.params.name === 'opencode_job_retry' ||
          (msg.params.name === 'opencode_job_status' && msg.params.arguments.ticket === retryTicket))) {
        send({ id: msg.id, result: { content: [], structuredContent: {
          ...job, ticket: retryTicket, retryOf: job.ticket, created: true,
        } } });
        return;
      }
      if (msg.params.name === 'opencode_job_status' && info.credentialFailure) {
        send({ id: msg.id, result: { content: [], structuredContent: {
          status: 'startup_failed', engine: 'dsh', problem: 'MISSING_CREDENTIAL · 缺少 DEEPSEEK_API_KEY。',
          canRetry: true, retryEngine: 'opencode', reviewOwner: 'antigravity',
        } } });
        return;
      }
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
  function frame(width, theme, chat = false, messages = true) {
    const el = document.createElement('iframe');
    el.width = width;
    el.height = chat ? 245 : 576;
    el.style.background = theme === 'dark' ? '#111317' : '#fff';
    document.body.append(el);
    frames.set(el.contentWindow, { theme, chat, messages, el });
    const doc = el.contentDocument;
    doc.open();
    doc.write(html);
    doc.close();
    return el;
  }
  const panels = [frame(426, 'dark'), frame(320, 'light', false, false), frame(270, 'dark')];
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
  const tipHeights = new Map();
  function verifyTip(el, title, detail, project = false, conversation = false) {
    const id = conversation ? 'conversation-engine-tip' : project ? 'project-engine-tip' : 'engine-tip';
    const selector = byId(el, conversation ? 'conversation-engine' : project ? 'project-engine' : 'execution-engine');
    const tip = byId(el, id);
    verify(el, id);
    if (!project && !conversation && el.contentDocument.documentElement.lang === 'zh-CN') {
      if (!tipHeights.has(el)) tipHeights.set(el, tip.offsetHeight);
      if (tip.offsetHeight !== tipHeights.get(el)) errors.push('engine tip height ' + el.width);
    }
    if (!selector.getAttribute('aria-describedby')?.split(' ').includes(id) ||
        tip.querySelector('strong').textContent !== title || !tip.querySelector('p').textContent.includes(detail) ||
        tip.getBoundingClientRect().top < selector.getBoundingClientRect().bottom || tip.scrollWidth > tip.clientWidth ||
        !tip.querySelector('svg').getBBox().width ||
        [...el.contentDocument.querySelectorAll('.engine-tip')].filter(item => item.getClientRects().length).length !== 1) {
      errors.push('engine tip ' + el.width + ' ' + title);
    }
  }
  const wait = () => new Promise((resolve) => setTimeout(resolve, 90));
  async function verifyHostCollapse() {
    const conversation = document.createElement('section');
    conversation.dataset.testid = 'conversation-view';
    const obsolete = document.createElement('aside');
    obsolete.setAttribute('data-opencode-conversation-status', '');
    document.body.append(conversation, obsolete);
    function group(toolName, combined = false) {
      const wrapper = document.createElement('section');
      const toggle = document.createElement('button');
      const content = document.createElement('article');
      toggle.dataset.testid = 'worked-for-collapsible';
      const step = (name) => ({ metadata: { toolCall: { name: 'mcp_opencode-executor_runner_' + name, id: name } } });
      // In a completed turn the host groups the handoff and background wait
      // under one toggle. A wait by itself must stay collapsed.
      const steps = combined ? [{}, step(toolName), {}, step('opencode_await_result')] : [step(toolName)];
      const fiber = { memoizedProps: { segment: { steps } } };
      toggle['__reactFiber$test'] = combined ? { return: { return: fiber } } : { alternate: fiber };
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

    const handoff = group('opencode_execute_plan', true);
    const legacy = group('opencode_delegate');
    const awaitResult = group('opencode_await_result');
    keepOpen(location.pathname);
    if (!handoff.content.isConnected || !legacy.content.isConnected || awaitResult.content.isConnected || obsolete.isConnected)
      errors.push('initial inline card visibility');
    await new Promise((resolve) => setTimeout(resolve, 320));
    handoff.setExpanded(false);
    await wait();
    if (!handoff.content.isConnected || !legacy.content.isConnected || awaitResult.content.isConnected ||
        conversation.querySelectorAll('article').length !== 2)
      errors.push('inline card visibility after automatic collapse');
    globalThis.opencodeInlineCards.dispose();
    conversation.remove();
  }

  (async () => {
    const hostCollapse = verifyHostCollapse();
    for (let n = 0; n < 25 && (!panels.every((el) => byId(el, 'plugin-current').textContent) ||
        byId(chatFrame, 'last').dataset.state !== 'running'); n++) await wait();
    verify(chatFrame, 'stop-run');
    const checkActivity = () => {
      verify(chatFrame, 'activity-events');
      const activity = byId(chatFrame, 'run-activity');
      if (activity.querySelectorAll('.startup-times span').length !== 4 ||
          !activity.querySelector('#activity-metrics').textContent.includes('39.09')) errors.push('startup timings');
      if (activity.closest('details') || activity.querySelectorAll('.agent-member').length !== 2 ||
          !activity.querySelector('time')?.getClientRects().length) errors.push('activity should stay visible');
    };
    checkActivity();
    if (!byId(chatFrame, 'status-title').textContent.includes('DeepSeek Harness')) errors.push('inline engine');
    if (byId(chatFrame, 'last').dataset.state !== 'running') errors.push('inline running status');
    byId(chatFrame, 'stop-run').click();
    for (let n = 0; n < 25 && byId(chatFrame, 'last').dataset.state !== 'stopping'; n++) await wait();
    if (!stopRequested || byId(chatFrame, 'last').dataset.state !== 'stopping') errors.push('inline stop');
    finished = true;
    for (let n = 0; n < 25 && byId(chatFrame, 'last').dataset.state !== 'stopped'; n++) await wait();
    if (byId(chatFrame, 'last').dataset.state !== 'stopped' || !byId(chatFrame, 'stop-run').hidden) errors.push('inline stopped');
    checkActivity();
    for (const { el, chat } of frames.values()) {
      verify(el, chat ? 'run-result' : 'execution-model');
      if (!chat && byId(el, 'plugin-current').textContent !== 'v' + version) errors.push('version');
      if (!chat) {
        verify(el, 'auto-execute');
        verify(el, 'execution-engine');
        const versionBox = byId(el, 'plugin-version').getBoundingClientRect();
        const menuBox = byId(el, 'ui-language').getBoundingClientRect();
        if (menuBox.top > versionBox.bottom || menuBox.left < versionBox.right) errors.push('header fit ' + el.width);
        verify(el, 'execution-selection');
        const model = byId(el, 'execution-model');
        const label = byId(el, 'execution-selection');
        if (model.selectedOptions[0].textContent !== 'Flash Preview v1.0 — Studio · routing group · studio/auto/flash-preview-v1.0'
            || label.querySelector('.model-id').textContent !== 'studio/auto/flash-preview-v1.0'
            || label.offsetHeight > model.offsetHeight) errors.push('model identity');
        verify(el, 'execution-variant');
        if (byId(el, 'execution-variant').value !== 'max' || byId(el, 'execution-variant').disabled) errors.push('variant');
        if (byId(el, 'mode-label').textContent !== 'Orchestrator 模式') errors.push('mode label');
      }
    }
    if (requests.length) errors.push('unexpected automatic review');
    for (const el of panels) {
      const badge = byId(el, 'plugin-version');
      if (badge.dataset.update !== 'true' || !byId(el, 'update-panel').hidden) errors.push('update badge');
      const target = byId(el, 'update-badge');
      verify(el, 'update-badge');
      if (target.textContent !== '↑ v99.0.0' || target.scrollWidth > target.clientWidth) errors.push('target version ' + el.width);
      target.click();
    }
    await wait();
    for (const el of panels) {
      verify(el, 'update-channel');
      const release = byId(el, 'update-release');
      release.open = true;
      verify(el, 'update-notes');
      const notes = byId(el, 'update-notes');
      if (notes.childElementCount || notes.textContent !== releaseText) errors.push('release notes');
      byId(el, 'update-install').click();
      verify(el, 'update-confirm');
      if (!byId(el, 'update-prompt').textContent.includes('99.0.0')) errors.push('update version');
      byId(el, 'update-cancel').click();
      byId(el, 'update-close').click();
      if (!byId(el, 'update-panel').hidden || frames.get(el.contentWindow).updates.join() !== 'auto,check') {
        errors.push('update actions');
      }
    }
    if (byId(chatFrame, 'review-send') || byId(chatFrame, 'review-text')) errors.push('summary forwarding control');
    const failedChat = frame(270, 'light', true);
    frames.get(failedChat.contentWindow).credentialFailure = true;
    for (let n = 0; n < 20 && !byId(failedChat, 'retry-note').querySelector('.retry-switch'); n++) await wait();
    verify(failedChat, 'retry-run');
    const options = byId(failedChat, 'retry-note');
    options.querySelector('.retry-switch').click();
    verify(failedChat, 'retry-note');
    if (!options.textContent.includes('仅本次改用 OpenCode') || !byId(failedChat, 'retry-run').disabled)
      errors.push('inline retry confirmation');
    options.querySelector('.utility').click();
    if (byId(failedChat, 'retry-run').disabled) errors.push('inline retry cancel');
    if (retryMessages.length) errors.push('retry request before click');
    byId(failedChat, 'retry-run').click();
    for (let n = 0; n < 20 && !byId(failedChat, 'retry-review').textContent.includes('已向本会话发送'); n++) await wait();
    verify(failedChat, 'retry-review');
    if (retryMessages.length !== 1 || !retryMessages[0].includes(retryTicket) ||
        !retryMessages[0].includes('opencode_await_result') || retryMessages[0].includes(job.summary) ||
        !byId(failedChat, 'retry-review').textContent.includes('已向本会话发送')) errors.push('inline retry review');
    frames.delete(failedChat.contentWindow);
    failedChat.remove();
    for (const el of panels) {
      if (!byId(el, 'engine-opencode').checked) errors.push('initial radio');
      verifyTip(el, '日常开发', '对比不同模型');
      byId(el, 'engine-claude').click();
    }
    await wait();
    for (const el of panels) {
      verify(el, 'execution-claude-model');
      verifyTip(el, '沿用项目规范', 'CLAUDE.md');
      verify(el, 'execution-claude-effort');
      if (!byId(el, 'execution-claude-effort').querySelector('option[value="max"]')) errors.push('Claude effort options');
      if (!byId(el, 'engine-claude').checked || !byId(el, 'execution-dsh-note').hidden ||
          !byId(el, 'execution-opencode').hidden) errors.push('Claude Code settings');
      byId(el, 'engine-dsh').click();
    }
    await wait();
    for (const el of panels) {
      verify(el, 'execution-dsh-note');
      verifyTip(el, '分工协作', '首次启动');
      verify(el, 'execution-output-tokens');
      verify(el, 'execution-dsh-model');
      verify(el, 'execution-dsh-model-info');
      if (!byId(el, 'engine-dsh').checked || byId(el, 'engine-opencode').checked) errors.push('switch engine');
      const model = byId(el, 'execution-dsh-model');
      if (model.options.length !== 3 || !byId(el, 'execution-dsh-model-info').textContent.includes('magpie/auto/')) {
        errors.push('Harness model defaults');
      }
      model.selectedIndex = 2;
      model.dispatchEvent(new Event('change'));
    }
    await wait();
    for (const el of panels) {
      verify(el, 'execution-dsh-model-info');
      if (!byId(el, 'execution-dsh-model-info').textContent.includes('provider/long-model-name')) errors.push('Harness selection');
      const model = byId(el, 'execution-dsh-model');
      model.selectedIndex = 1;
      model.dispatchEvent(new Event('change'));
    }
    await wait();
    for (const el of panels) {
      if (!byId(el, 'execution-dsh-model-info').textContent.includes('magpie/auto/')) errors.push('Harness reselect');
      verify(el, 'execution-dsh-effort');
      verify(el, 'execution-dsh-team');
      if (byId(el, 'execution-dsh-team').getAttribute('role') !== 'switch') errors.push('team switch');
      if (byId(el, 'execution-model').getClientRects().length) errors.push('visible OpenCode controls');
      const effort = byId(el, 'execution-dsh-effort');
      effort.value = 'max';
      effort.dispatchEvent(new Event('change'));
    }
    await wait();
    for (const el of panels) byId(el, 'execution-dsh-team').click();
    await wait();
    for (const el of panels) {
      if (!byId(el, 'execution-dsh-team').checked) errors.push('team enable');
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
      verifyTip(el, '分工协作', '智能体团队协作', true);
      verify(el, 'project-dsh-note');
      verify(el, 'project-output-tokens');
      verify(el, 'project-dsh-model');
      verify(el, 'project-dsh-model-info');
      if (!byId(el, 'project-dsh-model').selectedOptions[0].textContent.includes('magpie/auto/')) errors.push('project model inheritance');
      verify(el, 'project-dsh-effort');
      verify(el, 'project-dsh-team');
      if (!byId(el, 'project-dsh-effort').selectedOptions[0].textContent.includes('Max') ||
          !byId(el, 'project-dsh-team').checked) errors.push('project Harness inheritance');
      byId(el, 'project-dsh-team').click();
      verify(el, 'project-dsh-team-default');
      byId(el, 'project-dsh-team-default').click();
      if (!byId(el, 'project-dsh-team').checked) errors.push('team reset');
      if (!byId(el, 'project-engine').selectedOptions[0].textContent.includes('DeepSeek Harness'))
        errors.push('project inheritance');
    }
    for (const el of panels) byId(el, 'scope-conversation').click();
    await wait();
    for (const el of panels) {
      verify(el, 'conversation-list');
      verify(el, 'conversation-refresh');
      verify(el, 'conversation-id');
      byId(el, 'conversation-id').value = conversationId;
      byId(el, 'conversation-load').click();
    }
    await wait();
    for (const el of panels) {
      verify(el, 'conversation-editor');
      verify(el, 'conversation-engine');
      verifyTip(el, '分工协作', '智能体团队协作', false, true);
      verify(el, 'conversation-output-tokens');
      verify(el, 'conversation-effective');
      verify(el, 'conversation-workspace');
      verify(el, 'conversation-save');
      verify(el, 'conversation-reset');
      if (byId(el, 'conversation-engine').value !== '') errors.push('conversation inherited engine');
      if (!byId(el, 'conversation-engine-inherit').textContent.includes('DeepSeek Harness')) errors.push('conversation engine label');
      verify(el, 'conversation-dsh-note');
      verify(el, 'conversation-dsh-model');
      verify(el, 'conversation-dsh-model-info');
      verify(el, 'conversation-dsh-effort');
      verify(el, 'conversation-dsh-team');
      if (!byId(el, 'conversation-dsh-model').selectedOptions[0].textContent.includes('magpie/auto/'))
        errors.push('conversation Harness inheritance');
      const model = byId(el, 'conversation-dsh-model');
      model.selectedIndex = 2;
      model.dispatchEvent(new Event('change'));
    }
    await wait();
    for (const el of panels) {
      verify(el, 'conversation-dsh-model-info');
      if (!byId(el, 'conversation-dsh-model-info').textContent.includes('provider/long-model-name'))
        errors.push('conversation Harness selection');
      const effort = byId(el, 'conversation-dsh-effort');
      effort.value = 'max';
      effort.dispatchEvent(new Event('change'));
      byId(el, 'conversation-dsh-team').click();
      verify(el, 'conversation-effective');
      byId(el, 'conversation-engine').value = 'opencode';
      byId(el, 'conversation-engine').dispatchEvent(new Event('change'));
    }
    await wait();
    for (const el of panels) {
      verify(el, 'conversation-opencode');
      verify(el, 'conversation-model');
      verify(el, 'conversation-variant');
      const model = byId(el, 'conversation-model');
      if (model.options.length < 3 || !byId(el, 'conversation-model').options[2].textContent.includes('studio/auto/'))
        errors.push('conversation OpenCode model defaults');
      model.value = 'studio/auto/flash-preview-v1.0';
      model.dispatchEvent(new Event('change'));
      const variant = byId(el, 'conversation-variant');
      variant.value = 'max';
      variant.dispatchEvent(new Event('change'));
      if (!byId(el, 'conversation-selection').textContent.includes('Flash Preview')) errors.push('conversation OpenCode selection');
      if (!byId(el, 'conversation-effective').textContent.includes('studio/auto/')) errors.push('conversation OpenCode preview');
      byId(el, 'conversation-engine').value = 'dsh';
      byId(el, 'conversation-engine').dispatchEvent(new Event('change'));
    }
    await wait();
    for (const el of panels) {
      verify(el, 'conversation-dsh-model-info');
      if (!byId(el, 'conversation-dsh-model-info').textContent.includes('provider/long-model-name'))
        errors.push('conversation engine switch kept model');
      verifyTip(el, '分工协作', '智能体团队协作', false, true);
    }
    for (const el of panels) {
      const language = byId(el, 'ui-language');
      language.value = 'en';
      language.dispatchEvent(new Event('change'));
    }
    await wait();
    for (const el of panels) {
      verify(el, 'conversation-settings');
      verify(el, 'conversation-engine');
      verifyTip(el, 'Split up the work', 'Agent teams', false, true);
      verify(el, 'conversation-dsh-model');
      verify(el, 'conversation-dsh-effort');
      verify(el, 'conversation-dsh-team');
      verify(el, 'conversation-output-tokens');
      verify(el, 'conversation-effective');
      if (!byId(el, 'conversation-engine-inherit').textContent.includes('Inherit')) errors.push('conversation English inherit');
      if (!byId(el, 'conversation-dsh-model').options[0].textContent.includes('Inherit'))
        errors.push('conversation English model inherit');
      if (!byId(el, 'conversation-dsh-model-info').textContent.includes('provider/long-model-name'))
        errors.push('conversation language kept model');
      if (!byId(el, 'conversation-effective').textContent.includes('Unsaved')) errors.push('conversation English preview');
      if (!byId(el, 'conversation-workspace').textContent.startsWith('Workspace: ')) errors.push('conversation English workspace');
    }
    for (const el of panels) {
      const language = byId(el, 'ui-language');
      language.value = 'zh-CN';
      language.dispatchEvent(new Event('change'));
    }
    await wait();
    for (const el of panels) {
      verify(el, 'conversation-settings');
      if (byId(el, 'conversation-engine').value !== 'dsh') errors.push('conversation language kept engine');
      if (!byId(el, 'conversation-dsh-model-info').textContent.includes('provider/long-model-name'))
        errors.push('conversation Chinese kept model');
      if (!byId(el, 'conversation-engine-inherit').textContent.includes('继承上级')) errors.push('conversation Chinese inherit');
    }
    for (const [id, expected] of [['nav-tasks', 'task-list'],
      ['nav-history', 'history-list'], ['nav-diagnostics', 'run-check']]) {
      for (const el of panels) byId(el, id).click();
      await wait();
      for (const el of panels) verify(el, expected);
      if (id === 'nav-history') {
        for (const el of panels) byId(el, 'history-list').querySelector('.job:last-child').open = true;
        await wait();
        for (const el of panels) {
          const row = byId(el, 'history-list').querySelector('.job:last-child');
          row.querySelector('.retry-switch').click();
          verify(el, 'history-list');
          if (!row.textContent.includes('仅本次改用 DeepSeek Harness')) errors.push('history retry confirmation');
          row.querySelector('.retry-options .utility').click();
          row.open = false;
        }
      }
    }
    for (const el of panels) byId(el, 'run-check').click();
    await wait();
    for (const el of panels) {
      const list = byId(el, 'check-list');
      const info = list.querySelector('.badge[data-level="info"]').closest('.check-item');
      if (info.querySelector('button') || info.querySelector('summary').textContent !== '查看说明' ||
          !byId(el, 'check-feedback').textContent.includes('1 / 2 项通过 · 1 项提示')) errors.push('credential info');
      if (el === panels[1] && (!list.textContent.includes('复制修复请求') || list.textContent.includes('AI 修复'))) errors.push('manual repair');
      info.querySelector('details').open = true;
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
      if (!byId(el, 'check-feedback').textContent.includes('1 / 1 项通过 · 1 项提示') ||
          byId(el, 'check-feedback').dataset.level !== 'info') errors.push('rechecked info');
    }
    for (const [i, el] of panels.entries()) {
      byId(el, ['nav-settings', 'nav-settings', 'nav-history'][i]).click();
      byId(el, 'scope-global').click();
    }
    await wait();
    byId(panels[0], 'engine-opencode').click();
    await wait();
    verify(panels[0], 'execution-selection');
    if (byId(panels[0], 'execution-dsh-effort').getClientRects().length) errors.push('visible Harness controls');
    verify(panels[1], 'execution-dsh-note');
    const output = byId(panels[1], 'output-options');
    output.open = true;
    verify(panels[1], 'output-directory');
    verify(panels[1], 'retention-days');
    output.open = false;
    for (const el of panels) verify(el, 'plugin-version');
    const narrow = panels[2];
    byId(narrow, 'nav-settings').click();
    await wait();
    verify(narrow, 'ui-language');
    const language = byId(narrow, 'ui-language');
    language.value = 'en';
    language.dispatchEvent(new Event('change'));
    await wait();
    verify(narrow, 'execution-engine');
    verifyTip(narrow, 'Split up the work', 'Agent teams');
    verify(narrow, 'execution-dsh-model-info');
    if (!byId(narrow, 'execution-dsh-model-info').textContent.includes('magpie/auto/')) errors.push('change language kept selected model');
    if (language.value !== 'en' || !/settings/i.test(byId(narrow, 'nav-settings').textContent)) errors.push('English settings');
    const narrowHost = frames.get(narrow.contentWindow);
    narrowHost.preview = '99.0.0-beta.10';
    byId(narrow, 'plugin-version').click();
    await wait();
    verify(narrow, 'update-install');
    const updateBadge = byId(narrow, 'update-badge');
    if (updateBadge.textContent !== '↑ v' + narrowHost.preview || updateBadge.scrollWidth > updateBadge.clientWidth ||
        byId(narrow, 'update-install').textContent !== 'Update now') errors.push('English preview badge');
    if (byId(narrow, 'update-title').textContent !== 'Plugin updates' ||
        byId(narrow, 'update-check').textContent !== 'Check for updates') errors.push('English update');
    byId(narrow, 'update-install').click();
    verify(narrow, 'update-confirm');
    if (!byId(narrow, 'update-prompt').textContent.includes('backed up')) errors.push('English update prompt');
    byId(narrow, 'nav-history').click();
    await wait();
    if (!byId(narrow, 'update-panel').hidden) errors.push('stale update prompt');
    const failed = byId(narrow, 'history-list').querySelector('.job:last-child');
    failed.open = true;
    await wait();
    failed.querySelector('.retry-switch').click();
    verify(narrow, 'history-list');
    if (!failed.textContent.includes('Confirm retry')) errors.push('English retry');
    byId(narrow, 'nav-diagnostics').click();
    await wait();
    byId(narrow, 'run-check').click();
    await wait();
    const checks = byId(narrow, 'check-list');
    if (!byId(narrow, 'check-feedback').textContent.includes('0 / 1 passed · 1 note') ||
        !checks.textContent.includes('Learn more')) errors.push('English info');
    const ai = checks.querySelector('.check-actions button');
    if (ai.textContent !== 'AI repair' || !checks.textContent.includes('Configure providers')) errors.push('English diagnostics');
    ai.click();
    verify(narrow, 'check-list');
    const sendAI = checks.querySelector('.check-confirm button.primary');
    if (sendAI.textContent !== 'Send to Antigravity' || checks.querySelector('.ai-preview').value !== preview ||
        prepared || requests.length) errors.push('AI confirmation');
    sendAI.click();
    await wait();
    verify(narrow, 'check-feedback');
    if (prepared !== 1 || requests.length !== 1 || requests[0] !== preview ||
        !byId(narrow, 'check-feedback').textContent.includes('Sent to this Antigravity chat')) errors.push('AI message');
    byId(narrow, 'nav-settings').click();
    await wait();
    // Another window installed the update. The old host still shows its running version.
    narrowHost.pending = true;
    byId(narrow, 'plugin-version').click();
    await wait();
    byId(narrow, 'update-close').click();
    verify(narrow, 'update-badge');
    if (updateBadge.textContent !== 'Reload needed' || updateBadge.scrollWidth > updateBadge.clientWidth ||
        byId(narrow, 'plugin-current').textContent !== 'v' + version) errors.push('pending version badge');
    language.value = 'zh-CN';
    language.dispatchEvent(new Event('change'));
    await wait();
    if (updateBadge.textContent !== '待重载') errors.push('pending version language');
    byId(narrow, 'nav-history').click();
    await wait();
    verify(narrow, 'history-list');
    if (!byId(narrow, 'nav-history').textContent.includes('历史')) errors.push('locale restore');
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
      '--window-size=1080,920', '--virtual-time-budget=7500', '--dump-dom', pathToFileURL(fixture).href];
    if (process.env.OPENCODE_LAYOUT_PNG) args.unshift('--screenshot=' + path.resolve(process.env.OPENCODE_LAYOUT_PNG));
    const { stdout } = await promisify(execFile)(browser, args, { windowsHide: true, timeout: 60_000, maxBuffer: 3_000_000 });
    assert.match(stdout.slice(0, 1000), /data-layout="passed"/);
  } finally {
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('executor-layout-'));
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});
