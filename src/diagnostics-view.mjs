import { engineName } from './engines.mjs';
import { helpLinks } from './help-links.mjs';
import { repairRequest } from './ai-repair.mjs';
import { repairProgress } from './repair-progress.mjs';
import { isEnglish, t } from './i18n.mjs';

const byId = (id) => document.getElementById(id);
const labels = { ok: ['通过', 'Passed'], error: ['异常', 'Failed'], warning: ['请检查', 'Review'], info: ['提示', 'Info'] };
const targets = {
  models: ['刷新并选择模型', 'Refresh and select a model'],
  output: ['调整产物目录', 'Change output folder'],
  workspace: ['更改工作目录', 'Change workspace'],
};
const linkLabels = {
  node: 'Download Node.js', opencode: 'Install OpenCode', harness: 'ACP configuration', claude: 'Install Claude Code',
  providers: 'Configure providers', models: 'Models and effort levels', plugins: 'Install Agent Bridge',
  powershell: 'Windows PowerShell help',
};
const help = [
  ['providers', '在 OpenCode 中配置供应商，回到设置刷新模型列表。',
    'Configure a provider in OpenCode, then refresh the model list in Settings.'],
  ['harness', '使用官方 API 时，在本机设置 DEEPSEEK_API_KEY 并重启宿主。请勿在此粘贴密钥。',
    'For the official API, set DEEPSEEK_API_KEY locally and restart the host. Never paste your key here.'],
  ['claude', '运行 claude --version 和 claude auth status 检查版本和登录状态。',
    'Run claude --version and claude auth status to check your installation and sign-in.'],
  ['node', '按所选引擎的要求安装 Node.js，重启宿主后重新自检。',
    'Install a Node.js version supported by your engine, restart the host, then run the check again.'],
  ['plugins', '重装时先结束任务，解压完整安装包，再从包含 plugin.json 的目录安装。',
    'Before reinstalling, finish any active tasks, extract the full package and install from the folder containing plugin.json.'],
];

export function diagnosticsView({ request, openLink, chat, feedback, navigate, navigateConversation, node, badge, date }) {
  const check = byId('run-check');
  const input = byId('check-workspace');
  const conversationSelect = byId('check-conversation');
  const suggestions = byId('check-projects');
  const note = byId('check-feedback');
  const outcome = byId('repair-feedback');
  const list = byId('check-list');
  const guides = byId('check-guides');
  const progress = repairProgress(request);
  let panel, busy, dismiss;
  let unreadRepair = false;
  let version = 0;
  let conversations = [];

  function button(text, style, click) {
    const el = node('button', style, text);
    el.type = 'button';
    el.addEventListener('click', click);
    return el;
  }

  function officialLink(parent, link) {
    // Match the complete destination and use the trusted label, never a URL from CLI output.
    const key = link && Object.keys(helpLinks).find((id) => helpLinks[id].url === link.url);
    const target = key && helpLinks[key];
    if (!target || !target.url.startsWith('https://')) return;
    const fallback = node('p', 'muted');
    fallback.hidden = true;
    const open = button(t(target.label, linkLabels[key]), 'check-link', async () => {
      if (open.disabled) return;
      open.disabled = true;
      try {
        const result = await openLink(target.url);
        if (result?.isError) throw new Error();
        fallback.hidden = true;
      } catch {
        fallback.textContent = t('请在浏览器打开 ', 'Open this link in your browser ') + target.url;
        fallback.hidden = false;
      } finally { open.disabled = false; }
    });
    open.title = target.url;
    parent.append(open, fallback);
  }

  // The server's preview is the only text offered for manual copying. Never
  // include local repair details, a prepared grant or a host error in the UI copy.
  function preview(text) {
    const field = node('textarea', 'ai-preview');
    field.setAttribute('aria-label', t('脱敏请求预览', 'Redacted request preview'));
    field.readOnly = true;
    field.rows = 6;
    field.value = text;
    return field;
  }

  function manualRequest(prompt, text, reason, copyNow = false) {
    if (reason) prompt.append(node('p', '', reason));
    const field = preview(text);
    const note = node('p', 'muted');
    note.setAttribute('role', 'status');
    async function copy() {
      try {
        await navigator.clipboard.writeText(text);
        note.textContent = copyNow ? t('已复制脱敏请求，尚未发送。', 'Redacted request copied. Nothing was sent.')
          : t('已复制脱敏请求。', 'Redacted request copied.');
      } catch {
        if (prompt.hidden || field.isConnected === false) return;
        field.focus();
        field.select();
        note.textContent = t('已选中，请按 Ctrl+C 复制。', 'Text selected. Press Ctrl+C to copy.');
      }
    }
    prompt.append(node('p', 'muted', t('请将脱敏请求粘贴到当前 Antigravity 会话，确认后再发送。手动发送会消耗模型用量，不附带本机操作授权。',
      'Paste the redacted request into this Antigravity chat and review it before sending. Sending uses model tokens and grants no permission to make local changes.')),
      field, note);
    if (!copyNow) {
      const actions = node('div', 'check-actions');
      actions.append(button(t('复制请求', 'Copy request'), 'utility', copy));
      prompt.append(actions);
    }
    return copy;
  }

  async function sendRepair(ai, args, valid) {
    function fallback(reason, guidance) {
      feedback(note, reason + t('不会自动重发。', ' No automatic retry.'), 'warning');
      const prompt = node('div', 'check-confirm');
      manualRequest(prompt, ai.preview, guidance);
      list.append(prompt);
    }
    const unsupported = t('当前宿主不支持发送消息。', 'This host cannot send messages.');
    if (!chat.supported()) return fallback(unsupported);
    let prepared;
    try {
      const result = await request('opencode_prepare_ai_repair',
        { ...args, token: ai.token, confirm: true }, { timeout: 15_000 });
      if (!valid()) return;
      // Only an explicitly disclosed local authorization may add instructions.
      const id = ai.detail && result.text?.slice(ai.preview.length).match(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/i)?.[0];
      if ((ai.detail && !id) || result.text !== repairRequest(ai.preview, id)) throw new Error();
      prepared = result.text;
    } catch {
      if (valid()) feedback(note, t('未能确认修复方案，未发送。请重新检查。',
        'Could not confirm the repair plan. No message was sent. Run the check again.'), 'error');
      return;
    }

    const wait = ai.detail ? t('等会话处理完成后再复检。提前复检会使未使用的授权失效。',
      'Wait for the chat to finish. Checking again now cancels any unused authorization.')
      : t('处理完成后请点击「重新检查」。', 'Select Check again when finished.');
    if (!chat.supported()) return fallback(unsupported);
    feedback(note, t('正在发送给当前 Antigravity 会话…', 'Sending to this Antigravity chat…'));
    let response;
    try {
      response = await chat.send(prepared);
      if (!response || typeof response !== 'object') throw new Error();
    } catch {
      if (valid()) fallback(t('未确认发送结果。请先核对会话，避免重复发送。',
        'Delivery is uncertain. Check the chat first to avoid duplicates.'), ai.detail ? wait : '');
      return;
    }
    if (!valid()) return;
    if (response.isError) return fallback(t('宿主拒绝了发送请求。', 'The host declined the message.'));
    feedback(note, t('已发送给当前 Antigravity 会话，尚未确认修复结果。', 'Sent to this Antigravity chat. Repair has not been verified. ') + wait);
  }

  function renderConversations() {
    const previous = conversationSelect.value;
    const placeholder = new Option(t('全局或项目目录', 'Global or project folder'), '');
    conversationSelect.replaceChildren(placeholder, ...conversations.map((item) => new Option(
      item.alias || item.title || item.conversationId.slice(0, 8), item.conversationId)));
    conversationSelect.value = conversations.some((item) => item.conversationId === previous) ? previous : '';
  }

  function selectedConversation() {
    return conversations.find((item) => item.conversationId === conversationSelect.value);
  }

  function showActions(row, item, workspace, valid, conversationId) {
    const controls = node('div', 'check-actions');
    const { repair, aiRepair: ai, navigate: name } = item;
    const filled = (value) => typeof value === 'string' && value.trim();
    const repairable = repair && [repair.token, repair.label, repair.detail].every(filled);
    const assisted = ai && filled(ai.token) &&
      filled(ai.preview) && (ai.detail === undefined || filled(ai.detail));
    const prompt = node('div', 'check-confirm');
    prompt.hidden = true;

    function offer(label, mode) {
      const viaChat = mode !== 'local';
      const style = viaChat ? 'utility' : 'utility primary';
      const start = button(label, style, () => {
        if (!valid() || busy || !prompt.hidden) return;
        dismiss?.();
        const cancel = () => {
          if (dismiss !== cancel) return;
          dismiss = undefined;
          controls.hidden = false;
          prompt.hidden = true;
          prompt.replaceChildren();
        };
        dismiss = cancel;
        controls.hidden = true;
        prompt.hidden = false;
        const actions = node('div', 'check-actions');
        const manual = mode === 'copy' || (viaChat && !chat.supported());
        let copy;
        prompt.append(node('strong', '', label));
        if (manual) {
          const reason = mode === 'copy' ? '' : t('当前宿主不支持直接发送消息，尚未发送。',
            'This host cannot send chat messages directly. Nothing was sent.');
          copy = manualRequest(prompt, ai.preview, reason, mode === 'copy');
        } else {
          if (viaChat) {
            prompt.append(node('p', '', t('将下方脱敏请求发送给当前 Antigravity 会话，会消耗模型用量。',
              'Sending the redacted request below to this Antigravity chat uses model tokens.')),
              preview(ai.preview));
            if (ai.detail) prompt.append(node('strong', '', t('本次授权范围（仅本机显示）', 'Authorized action (shown locally only)')),
              node('p', '', ai.detail), node('p', 'muted', t('将附加一次性授权编号和调用说明，授权最长有效 5 分钟。',
                'The request includes instructions and a single-use authorization ID valid for up to 5 minutes.')));
          } else prompt.append(node('p', '', repair.detail));
          const send = viaChat ? t('发送给 Antigravity', 'Send to Antigravity') : t('确认修复', 'Confirm repair');
          actions.append(button(send, 'utility primary', () => {
            if (dismiss !== cancel || !valid() || busy) return;
            return run(viaChat ? { ai } : { repair });
          }));
        }
        const back = button(manual ? t('关闭', 'Close') : t('取消', 'Cancel'), 'utility', () => { cancel(); start.focus(); });
        actions.append(back);
        prompt.append(actions);
        back.focus();
        // Only a click explicitly labelled as a copy may write to the clipboard.
        if (mode === 'copy') return copy();
      });
      controls.append(start);
    }
    if (repairable) offer(repair.label, 'local');
    if (assisted) {
      if (!chat.supported()) offer(t('复制修复请求', 'Copy repair request'), 'copy');
      else offer(item.id === 'credential' ? t('AI 排查建议', 'AI troubleshooting tips') : t('AI 修复', 'AI repair'), 'chat');
    }
    if (repairable || assisted) row.append(prompt);
    if (Object.hasOwn(targets, name)) {
      controls.append(button(t(...targets[name]), 'utility', () => {
        if (!valid() || busy) return;
        dismiss?.();
        if (conversationId) return navigateConversation?.(conversationId, workspace);
        if (name !== 'workspace') return navigate(name, workspace);
        input.focus();
        input.select();
      }));
    }
    if (controls.childElementCount) row.append(controls);
  }

  function showGuide(row, item, actionable) {
    if (item.guide) {
      const guide = node('details', 'check-guide');
      const label = actionable ? t('解决步骤', 'How to fix') : t('查看说明', 'Learn more');
      guide.append(node('summary', '', label), node('p', 'muted', item.guide));
      officialLink(guide, item.link);
      row.append(guide);
    } else officialLink(row, item.link);
  }

  function render(report, workspace, valid) {
    const passed = report.checks.filter((item) => item.status === 'ok').length;
    const info = report.checks.filter((item) => item.status === 'info').length;
    const total = report.checks.length - info;
    const engine = report.engine ? engineName(report.engine) : t('引擎未确定', 'Unknown engine');
    const conversation = report.conversation && typeof report.conversation === 'object' ? report.conversation : null;
    const summary = conversation
      ? [t('会话', 'Conversation'),
        conversation.title || conversation.conversationId || t('未命名会话', 'Untitled conversation'), engine]
      : [workspace ? t('项目', 'Project') : t('全局', 'Global'), engine];
    if (total) summary.push(passed + ' / ' + total + t(' 项通过', ' passed'));
    if (info) summary.push(info + t(' 项提示', info === 1 ? ' note' : ' notes'));
    summary.push(date(report.checkedAt));
    feedback(note, summary.join(' · '), passed !== total ? 'warning' : info ? 'info' : 'ok');
    const conversationId = conversation?.conversationId || conversationSelect.value || '';
    for (const item of report.checks) {
      const row = node('div', 'check-item');
      const label = Object.hasOwn(labels, item.status) ? labels[item.status] : labels.warning;
      const prefix = item.rechecked ? t('已自动复查 · ', 'Rechecked automatically · ') : '';
      row.append(node('strong', '', item.title), badge(t(...label), item.status), node('p', 'muted', prefix + item.message));
      if (item.status !== 'ok') {
        const actionable = item.status === 'error' || (item.status === 'warning' && item.id !== 'credential');
        if (actionable) showActions(row, item, workspace, valid, conversationId);
        showGuide(row, item, actionable);
      }
      list.append(row);
    }
  }

  function clear() {
    ++version;
    unreadRepair = false;
    dismiss?.();
    list.replaceChildren();
    check.textContent = t('运行自检', 'Run check');
    feedback(note, '');
    feedback(outcome, '');
  }

  // A new scope, panel or check invalidates all buttons from the old report.
  async function run({ repair, ai } = {}) {
    if (!panel || busy) return;
    clear();
    const workspace = input.value.trim();
    const conversationId = conversationSelect.value || '';
    const args = { panel, ...(conversationId && { conversationId }), ...(workspace && { workspace }) };
    const current = busy = version;
    const valid = () => version === current && input.value.trim() === workspace && conversationSelect.value === conversationId;
    check.disabled = input.disabled = conversationSelect.disabled = true;
    if (repair) {
      check.textContent = t('修复中…', 'Repairing…');
      progress.start(panel, repair);
    } else feedback(note, ai ? t('正在确认修复方案…', 'Confirming the repair plan…')
      : t('正在检查本机环境…', 'Checking the local environment…'));
    try {
      if (ai) await sendRepair(ai, args, valid);
      else if (repair) {
        const result = await request('opencode_repair', { ...args, token: repair.token, confirm: true }, { timeout: 660_000 });
        if (!valid()) return;
        feedback(outcome, result.message || (result.ok ? t('修复完成。', 'Repair complete.') : t('修复未完成。', 'Repair incomplete.')),
          result.ok ? 'ok' : 'error');
        if (result.report) render(result.report, workspace, valid);
        else feedback(note, t('没有复检结果，请重新检查。', 'No verification result. Run the check again.'), 'warning');
      } else {
        const report = await request('opencode_self_check', args, { timeout: 75_000 });
        if (valid()) render(report, workspace, valid);
      }
    } catch (error) {
      if (valid()) feedback(note, (repair ? t('修复未确认，请重新检查。', 'Repair unconfirmed. Run the check again. ')
        : t('自检失败。', 'Check failed. ')) + error.message, 'error');
    } finally {
      if (busy === current) {
        if (repair) {
          unreadRepair = !panel;
          progress.stop();
        }
        busy = undefined;
        check.disabled = input.disabled = conversationSelect.disabled = false;
        if (valid()) check.textContent = t('重新检查', 'Check again');
        else if (panel) feedback(note, t('上次操作已结束，请重新检查。', 'The previous operation ended. Run the check again.'));
      }
    }
  }

  async function open(id) {
    panel = id;
    // Keep the original scope pinned through the repair, including a result
    // that arrived while another tab was visible.
    if (progress.active) return progress.resume();
    if (unreadRepair) {
      unreadRepair = false;
      return;
    }
    const current = version;
    if (busy) feedback(note, t('上次操作仍在进行，请稍候。', 'Waiting for the previous operation to finish…'));
    try {
      const data = await request('opencode_project', { panel, action: 'list' });
      if (current === version) suggestions.replaceChildren(...data.projects.map((p) => new Option(p.workspace, p.workspace)));
    } catch { /* A path can also be typed manually. */ }
    try {
      const data = await request('opencode_conversation', { panel, action: 'list' });
      if (current === version) {
        conversations = Array.isArray(data.conversations) ? data.conversations : [];
        renderConversations();
      }
    } catch { /* Conversation-scoped checks stay optional. */ }
  }

  function close(reset = false) {
    panel = undefined;
    if (!reset && progress.active) return progress.pause();
    progress.stop();
    clear();
    if (!reset) return;
    busy = undefined;
    input.value = '';
    conversations = [];
    conversationSelect.value = '';
    conversationSelect.replaceChildren(new Option(t('全局或项目目录', 'Global or project folder'), ''));
    check.disabled = input.disabled = conversationSelect.disabled = false;
    suggestions.replaceChildren();
    byId('check-help').open = false;
    guides.replaceChildren();
  }

  function relocalize() {
    if (progress.active) {
      check.textContent = t('修复中…', 'Repairing…');
      progress.render();
    } else if (unreadRepair) {
      check.textContent = t('重新检查', 'Check again');
    } else if (!panel) close(true);
  }

  byId('check-help').addEventListener('toggle', () => {
    if (!byId('check-help').open || guides.childElementCount) return;
    for (const [key, zh, en] of help) {
      const row = node('div');
      row.append(node('p', 'muted', isEnglish() ? en : zh));
      officialLink(row, helpLinks[key]);
      guides.append(row);
    }
  });
  check.addEventListener('click', () => run());
  input.addEventListener('input', clear);
  conversationSelect.addEventListener('change', () => {
    clear();
    const conversation = selectedConversation();
    if (!conversation) return;
    if (conversation.workspace) input.value = conversation.workspace;
    else input.value = '';
  });
  return { open, close, relocalize };
}
