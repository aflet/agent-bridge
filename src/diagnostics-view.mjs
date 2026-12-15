import { engineName } from './engines.mjs';
import { helpLinks } from './help-links.mjs';

const byId = (id) => document.getElementById(id);
const labels = { ok: '通过', error: '异常', warning: '请检查' };
const targets = { models: '刷新并选择模型', output: '调整产物目录', workspace: '更改工作目录' };
const help = [
  ['providers', '在 OpenCode 中配置供应商，回到设置刷新模型列表。'],
  ['harness', '使用官方 API 时，在本机设置 DEEPSEEK_API_KEY 并重启宿主。请勿在此粘贴密钥。'],
  ['node', '按所选引擎的要求安装 Node.js，重启宿主后重新自检。'],
  ['plugins', '重装时先结束任务，解压完整安装包，再从包含 plugin.json 的目录安装。'],
];

export function diagnosticsView({ request, openLink, feedback, navigate, node, badge, date }) {
  const check = byId('run-check');
  const input = byId('check-workspace');
  const suggestions = byId('check-projects');
  const note = byId('check-feedback');
  const outcome = byId('repair-feedback');
  const list = byId('check-list');
  const guides = byId('check-guides');
  let panel, busy, dismiss;
  let version = 0;

  function button(text, style, click) {
    const el = node('button', style, text);
    el.type = 'button';
    el.addEventListener('click', click);
    return el;
  }

  function officialLink(parent, link) {
    // Match the complete destination and use the trusted label, never a URL from CLI output.
    const target = link && Object.values(helpLinks).find((item) => item.url === link.url);
    if (!target || !target.url.startsWith('https://')) return;
    const fallback = node('p', 'muted');
    fallback.hidden = true;
    const open = button(target.label, 'check-link', async () => {
      if (open.disabled) return;
      open.disabled = true;
      try {
        const result = await openLink(target.url);
        if (result?.isError) throw new Error();
        fallback.hidden = true;
      } catch {
        fallback.textContent = '请在浏览器打开 ' + target.url;
        fallback.hidden = false;
      } finally { open.disabled = false; }
    });
    open.title = target.url;
    parent.append(open, fallback);
  }

  function showActions(row, item, workspace, valid) {
    const controls = node('div', 'check-actions');
    const { repair, navigate: name } = item;
    const repairable = repair && [repair.token, repair.label, repair.detail].every((value) => typeof value === 'string' && value.trim());
    if (repairable) {
      const prompt = node('div', 'check-confirm');
      prompt.hidden = true;
      const start = button(repair.label, 'utility primary', () => {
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
        const confirm = button('确认修复', 'utility primary', () => {
          if (dismiss !== cancel || !valid() || busy) return;
          return run(repair.token);
        });
        const back = button('取消', 'utility', () => { cancel(); start.focus(); });
        actions.append(confirm, back);
        prompt.append(node('strong', '', repair.label), node('p', '', repair.detail), actions);
        back.focus();
      });
      controls.append(start);
      row.append(prompt);
    }
    if (Object.hasOwn(targets, name)) {
      controls.append(button(targets[name], 'utility', () => {
        if (!valid() || busy) return;
        dismiss?.();
        if (name !== 'workspace') return navigate(name, workspace);
        input.focus();
        input.select();
      }));
    }
    if (repairable || Object.hasOwn(targets, name)) row.append(controls);
    if (item.guide) {
      const guide = node('details', 'check-guide');
      guide.append(node('summary', '', '解决步骤'), node('p', 'muted', item.guide));
      officialLink(guide, item.link);
      row.append(guide);
    } else officialLink(row, item.link);
  }

  function render(report, workspace, valid) {
    const passed = report.checks.filter((item) => item.status === 'ok').length;
    const engine = report.engine ? engineName(report.engine) : '引擎未确定';
    feedback(note, (workspace ? '项目' : '全局') + ' · ' + engine + ' · '
      + passed + ' / ' + report.checks.length + ' 项通过 · ' + date(report.checkedAt),
      passed === report.checks.length ? 'ok' : 'warning');
    for (const item of report.checks) {
      const row = node('div', 'check-item');
      row.append(node('strong', '', item.title), badge(labels[item.status], item.status), node('p', 'muted', item.message));
      if (item.status !== 'ok') showActions(row, item, workspace, valid);
      list.append(row);
    }
  }

  function clear() {
    ++version;
    dismiss?.();
    list.replaceChildren();
    check.textContent = '运行自检';
    feedback(note, '');
    feedback(outcome, '');
  }

  // A new scope, panel or check invalidates all buttons from the old report.
  async function run(token) {
    if (!panel || busy) return;
    clear();
    const workspace = input.value.trim();
    const args = { panel, ...(workspace && { workspace }) };
    const current = busy = version;
    const valid = () => version === current && input.value.trim() === workspace;
    check.disabled = input.disabled = true;
    feedback(note, token ? '正在修复并复检…' : '正在检查本机环境…');
    try {
      if (token) {
        const result = await request('opencode_repair', { ...args, token, confirm: true }, { timeout: 660_000 });
        if (!valid()) return;
        feedback(outcome, result.message || (result.ok ? '修复完成。' : '修复未完成。'), result.ok ? 'ok' : 'error');
        if (result.report) render(result.report, workspace, valid);
        else feedback(note, '没有复检结果，请重新检查。', 'warning');
      } else {
        const report = await request('opencode_self_check', args);
        if (valid()) render(report, workspace, valid);
      }
    } catch (error) {
      if (valid()) feedback(note, (token ? '修复未确认，请重新检查。' : '自检失败。') + error.message, 'error');
    } finally {
      if (busy === current) {
        busy = undefined;
        check.disabled = input.disabled = false;
        if (valid()) check.textContent = '重新检查';
        else if (panel) feedback(note, '上次操作已结束，请重新检查。');
      }
    }
  }

  async function open(id) {
    panel = id;
    const current = version;
    if (busy) feedback(note, '上次操作仍在进行，请稍候。');
    try {
      const data = await request('opencode_project', { panel, action: 'list' });
      if (current === version) suggestions.replaceChildren(...data.projects.map((p) => new Option(p.workspace, p.workspace)));
    } catch { /* A path can also be typed manually. */ }
  }

  function close(reset = false) {
    panel = undefined;
    clear();
    if (!reset) return;
    busy = undefined;
    input.value = '';
    check.disabled = input.disabled = false;
    suggestions.replaceChildren();
    byId('check-help').open = false;
  }

  byId('check-help').addEventListener('toggle', () => {
    if (!byId('check-help').open || guides.childElementCount) return;
    for (const [key, text] of help) {
      const row = node('div');
      row.append(node('p', 'muted', text));
      officialLink(row, helpLinks[key]);
      guides.append(row);
    }
  });
  check.addEventListener('click', () => run());
  input.addEventListener('input', clear);
  return { open, close };
}
