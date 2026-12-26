import { t } from './i18n.mjs';

function node(tag, css = '', text = '') {
  const element = document.createElement(tag);
  element.className = css;
  if (text) element.textContent = text;
  return element;
}

function action(label, css, click) {
  const button = node('button', css, label);
  button.type = 'button';
  button.addEventListener('click', click);
  return button;
}

export function runAccess(choice, binding, request, valid, change, draw) {
  const access = choice.access;
  let current = access.initial ?? { ...access, workspace: choice.workspace };
  const root = node('div', 'run-access');
  const settings = node('details', 'access-settings');
  const overview = node('summary');
  const folder = node('span', 'access-folder');
  const policy = node('span', 'muted');
  overview.append(folder, policy, node('span', 'access-adjust', t('调整', 'Adjust')));
  const fields = node('div', 'choice-fields');
  const directory = node('input', 'run-directory');
  directory.type = 'text';
  directory.spellcheck = false;
  directory.value = directory.title = current.workspace;
  directory.autocomplete = 'off';
  const mode = node('select', 'run-mode');
  const modes = { smart: t('智能授权', 'Smart'), strict: t('严格模式', 'Strict'), ask: t('逐次确认', 'Ask each time') };
  for (const [value, label] of Object.entries(modes)) mode.append(new Option(label, value));
  mode.value = choice.permissionMode ?? 'smart';
  for (const [control, name] of [[directory, t('工作目录', 'Working directory')], [mode, t('权限模式', 'Permission mode')]]) {
    const label = node('label', 'muted', name);
    label.append(control);
    fields.append(label);
  }
  const candidates = node('div', 'choice-paths');
  const hint = node('div', 'muted access-hint');
  const output = node('div', 'muted access-output');
  const warning = node('div', 'access-warning');
  warning.setAttribute('role', 'status');
  const sandbox = node('div', 'access-warning');
  sandbox.setAttribute('role', 'status');
  sandbox.hidden = true;
  const extras = node('details', 'access-extras');
  const summary = node('summary', '', t('附加只读路径', 'Additional read access'));
  const list = node('div', 'choice-paths');
  const input = node('textarea', 'extra-input');
  input.rows = 2;
  input.spellcheck = false;
  input.placeholder = t('每行一个本机绝对路径，可填文件或目录', 'One local absolute file or folder path per line');
  input.setAttribute('aria-label', input.placeholder);
  extras.append(summary, list, input);
  const commands = node('div', 'choice-paths');
  const approval = node('input');
  approval.type = 'checkbox';
  approval.addEventListener('change', draw);
  settings.append(overview, fields, candidates, hint, extras);
  root.append(settings, output, warning, sandbox, commands);
  let pending = Boolean(access.previewError), timer, revision = 0;
  let inspecting = false, probeId = 0;
  async function checkEngine(engine) {
    const id = ++probeId;
    inspecting = engine === 'dsh';
    sandbox.hidden = !inspecting;
    if (!inspecting) { sandbox.textContent = ''; return; }
    sandbox.textContent = t('正在检查 Harness 命令权限…', 'Checking Harness command permissions…');
    let status;
    try {
      const result = await request('opencode_execution_preview', { ...binding, workspace: current.workspace, inspectHarness: true });
      status = result.harnessAcl;
    } catch { status = 'unknown'; }
    if (!valid() || id !== probeId) return;
    inspecting = false;
    sandbox.hidden = status === 'ok';
    sandbox.textContent = status === 'risk'
      ? t('Harness 可能无法在此目录启动沙箱命令。需要编译或运行命令时，建议换用有权限的工程目录或其他执行器。',
        'Harness may not be able to start sandboxed commands here. For builds or commands, consider another working folder or executor.')
      : status === 'ok' ? '' : t('无法预判 Harness 沙箱权限，将在执行时核对。', 'Harness sandbox permissions could not be checked in advance.');
    draw();
  }
  const checks = new Map();
  const normalize = path => path.toLowerCase().replaceAll('/', '\\').replace(/\\+$/, '');
  function describe() {
    const strict = mode.value === 'strict';
    const base = normalize(current.workspace);
    const inside = file => normalize(file) === base || normalize(file).startsWith(base + '\\');
    folder.textContent = t('工作目录 · ', 'Working folder · ') + current.workspace;
    policy.textContent = modes[mode.value];
    extras.hidden = strict;
    hint.textContent = strict ? t('执行器请求额外权限时自动拒绝。', 'Automatically deny extra permissions.')
      : mode.value === 'ask' ? t('执行器发来的每项权限请求都需确认。', 'Confirm each permission request from the executor.')
      : t('授权范围内的普通文件可直接读取，其他额外请求需确认。', 'Allow ordinary file reads in scope. Confirm other requests.');
    const suggestions = access.suggestions.filter(path => normalize(path) !== base);
    const buttons = suggestions.map(path => action(t('切换到 ', 'Switch to ') + path, 'choice-link', () => edit(path)));
    if (access.recommended && suggestions.includes(access.recommended)) {
      buttons.unshift(node('strong', 'access-warning', t('目标工程与当前目录不同，建议切换。相对路径将使用当前工作目录。',
        'The target project differs. Switch to it to resolve relative paths there.')));
    }
    if (current.workspace !== choice.workspace || (pending && access.previewError)) {
      buttons.push(action(t('恢复原目录', 'Restore original folder'), 'choice-link', () => edit(choice.workspace)));
    }
    candidates.replaceChildren(...buttons);
    candidates.hidden = !buttons.length;
    // A suggested workspace is not an extra read request. In particular a
    // destination should never be offered as a read-only permission.
    const targets = current.targets ?? [];
    const inputs = [...access.inputPaths.filter(p => /^[a-z]:[\\/]/i.test(p)),
      ...access.inputs.filter(file => !targets.some(target => normalize(target) === normalize(file)))];
    const files = [...new Map(inputs.filter(file => !inside(file)).map(file => [normalize(file), file])).values()];
    list.replaceChildren();
    checks.clear();
    for (const path of files) {
      const box = node('input');
      box.type = 'checkbox';
      const row = node('label', 'scope-item');
      row.append(box, node('span', '', path));
      checks.set(path, box);
      list.append(row);
    }
    extras.open = files.length > 0;
    if (files.length || (!access.initial && suggestions.length) || pending) settings.open = true;
    const warnings = [];
    if (pending && access.previewError) warnings.push(access.previewError);
    if (files.length) warnings.push(t('方案涉及工作目录外的路径。请核对工程目录和只读输入。',
      'The plan refers to paths outside this folder. Check the project and read access.'));
    if (current.queue?.position) warnings.push(current.queue.conflict
      ? t('工作目录或产物目录正被占用，确认后将排队。', 'Working or output folder in use. This run will queue.')
      : t('当前已达并发上限，确认后将排队。', 'At the concurrency limit. This run will queue.'));
    warning.textContent = warnings.join(' ');
    warning.hidden = !warnings.length;
    output.textContent = targets.length
      ? targets.map(file => t('交付文件 · ', 'Deliverable · ') + file).join('\n')
      : t('产物目录 · ', 'Output · ') + current.output;
    commands.replaceChildren();
    commands.hidden = !current.commands?.length;
    if (current.commands?.length) {
      commands.append(node('strong', '', t('本机检查命令', 'Local checks')));
      for (const check of current.commands) commands.append(node('code', '', check.directory + '\n' + check.command));
      if (current.checkApproval) {
        const label = node('label', 'scope-item');
        approval.checked = false;
        label.append(approval, node('span', '', t('允许在新目录运行以上检查', 'Approve these checks in the new folder')));
        commands.append(label);
      }
    }
  }
  function edit(path, wait = 0) {
    const stamp = ++revision;
    ++probeId;
    inspecting = false;
    sandbox.hidden = true;
    clearTimeout(timer);
    directory.value = path;
    pending = true;
    draw();
    warning.hidden = false;
    warning.textContent = t('正在核对目录…', 'Checking folder…');
    timer = setTimeout(async () => {
      if (!valid()) return;
      try {
        const result = await request('opencode_execution_preview', { ...binding, workspace: path.trim() });
        if (!valid() || revision !== stamp) return;
        current = result;
        directory.value = directory.title = result.workspace;
        pending = false;
        describe();
        change(result);
      } catch (error) {
        if (!valid() || revision !== stamp) return;
        warning.textContent = error.message || String(error);
        warning.hidden = false;
      }
      draw();
    }, wait);
  }
  directory.addEventListener('input', () => edit(directory.value, 400));
  mode.addEventListener('change', () => { describe(); draw(); });
  describe();
  return {
    root,
    checkEngine,
    busy(value) {
      for (const control of root.querySelectorAll('input, select, button, textarea')) control.disabled = value;
    },
    ready: () => !pending && !inspecting && (!current.checkApproval || approval.checked),
    workspace: () => current.workspace,
    value() {
      const readPaths = [...checks].filter(([, box]) => box.checked).map(([path]) => path);
      return { workspace: current.workspace, permissionMode: mode.value,
        readPaths: mode.value === 'strict' ? [] : [...new Set([...readPaths, ...input.value.split(/\r?\n/).map(p => p.trim()).filter(Boolean)])],
        ...(approval.checked && current.checkApproval && { checkApproval: current.checkApproval }) };
    },
  };
}

// Reuse the same controls in the chat and the task manager. The server
// consumes the nonce once, even with two windows open.
export function showPermission(host, request, job, finish) {
  const { ticket, permission: info } = job;
  const { token, conversationId } = info;
  const root = node('section', 'run-permission');
  root.setAttribute('role', 'alert');
  const names = { read: t('读取', 'Read'), search: t('搜索', 'Search'), edit: t('修改', 'Edit'),
    delete: t('删除', 'Delete'), move: t('移动', 'Move'), execute: t('执行命令', 'Run command'), fetch: t('联网', 'Network') };
  const kind = Object.hasOwn(names, info.kind) ? names[info.kind] : t('额外权限', 'Additional permission');
  root.append(node('strong', '', t('等待权限确认 · ', 'Permission required · ') + kind),
    node('div', 'muted', t('工作目录 · ', 'Working directory · ') + info.workspace));
  if (info.title && info.title !== info.command && !info.paths.some(path => info.title.endsWith(path))) {
    root.append(node('div', '', info.title));
  }
  for (const path of info.paths) root.append(node('code', '', path));
  if (info.command) root.append(node('code', '', info.command));
  if (info.reason) root.append(node('div', 'muted', t('工具说明 · ', 'Tool description · ') + info.reason));
  const deadline = new Date(info.expiresAt).toLocaleTimeString();
  root.append(node('div', 'muted', t('仅本次任务有效，' + deadline + ' 前未确认将拒绝此操作。', 'This task only. Automatically denied at ' + deadline + '.')));
  const buttons = node('div', 'choice-footer');
  const status = node('div', 'muted');
  root.append(buttons, status);
  let busy = false;
  function add(decision, text, css) {
    buttons.append(action(text, css, async () => {
      if (busy) return;
      busy = true;
      for (const button of buttons.children) button.disabled = true;
      try {
        await request('opencode_permission', { ticket, token, decision, ...(conversationId && { conversationId }) });
        status.textContent = t('已提交，正在继续…', 'Submitted. Resuming…');
      } catch (error) {
        status.textContent = error.message || String(error);
        busy = false;
        for (const button of buttons.children) button.disabled = false;
      }
      finish();
    }));
  }
  add('deny', t('拒绝', 'Deny'), 'utility danger');
  if (info.reusable) add('task', t('本次任务允许读取此文件', 'Allow this file for this task'), 'utility');
  add('once', t('仅允许一次', 'Allow once'), 'primary');
  host.replaceChildren(root);
  host.hidden = false;
}
