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

export function runAccess(choice, binding, request, valid, change, draw, declined, rememberDraft) {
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
  // Keep proposed grants visible even when the folder editor is folded.
  const proposed = node('div', 'choice-paths');
  const missing = node('div', 'access-warning');
  missing.setAttribute('role', 'status');
  const remember = node('input');
  remember.type = 'checkbox';
  const rememberRow = node('label', 'scope-item');
  rememberRow.append(remember, node('span', '', t('在本项目记住已勾选的只读权限', 'Remember the selected read permissions for this project')));
  const commands = node('div', 'choice-paths');
  const approval = node('input');
  approval.type = 'checkbox';
  approval.addEventListener('change', draw);
  settings.append(overview, fields, candidates, hint, extras);
  root.append(settings, proposed, missing, output, warning, sandbox, commands);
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
  const original = normalize(current.workspace);
  let suggestions = access.suggestedReads ?? [], reads = [], required = [], strictConflict = false;
  async function recheckReads() {
    const stamp = revision;
    try {
      const state = await request('opencode_job_status', { ticket: binding.ticket });
      if (!valid() || stamp !== revision || state.choice?.token !== binding.token) return;
      const next = state.choice.access;
      const refreshed = next.suggestedReads ?? [];
      if (next.previewError || normalize(next.initial?.workspace ?? state.choice.workspace) !== original ||
          suggestions.length !== refreshed.length || suggestions.some(entry => !refreshed.some(item =>
            entry.path === item.path && entry.directory === item.directory))) {
        throw new Error(t('输入或目录已变更，请重新打开确认卡。', 'Inputs or folders changed. Reopen the confirmation card.'));
      }
      suggestions = refreshed;
      describe();
      draw();
    } catch (error) {
      if (!valid() || stamp !== revision) return;
      warning.hidden = false;
      warning.textContent = error.message || String(error);
    }
  }
  function selectedReads() {
    return reads.filter(entry => checks.get(entry.path)?.checked);
  }
  function readPaths() {
    if (mode.value === 'strict') return [];
    const checked = [...checks].filter(([, box]) => box.checked).map(([path]) => path);
    return [...new Set([...checked, ...input.value.split(/\r?\n/).map(p => p.trim()).filter(Boolean)])];
  }
  // The server still verifies physical paths and file types at confirmation.
  function checkInputs() {
    const grants = readPaths().map(normalize);
    const absent = !strictConflict && required.find(file => !grants.some(path =>
      normalize(file) === path || normalize(file).startsWith(path + '\\')));
    missing.hidden = !absent || reads.some(entry => entry.blocked);
    missing.textContent = missing.hidden ? '' : t('请勾选必要的只读输入或调整工作目录 · ',
      'Select the required read access or change the working folder · ') + absent;
  }
  function inputsChanged() {
    checkInputs();
    draw();
  }
  function updateRemember() {
    rememberRow.hidden = mode.value !== 'smart' || !selectedReads().some(entry => !entry.remembered);
    if (rememberRow.hidden) remember.checked = false;
  }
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
    const folders = access.suggestions.filter(path => normalize(path) !== base);
    const buttons = folders.map(path => action(t('切换到 ', 'Switch to ') + path, 'choice-link', () => edit(path)));
    if (access.recommended && folders.includes(access.recommended)) {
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
    required = access.inputPaths.filter(p => /^[a-z]:[\\/]/i.test(p) && !inside(p));
    const inputs = [...required,
      ...access.inputs.filter(file => !targets.some(target => normalize(target) === normalize(file)))];
    const display = new Map(inputs.filter(file => !inside(file)).map(file => [normalize(file), file]));
    list.replaceChildren();
    checks.clear();
    proposed.replaceChildren();
    strictConflict = strict && required.length > 0;
    reads = strict || pending || access.previewError || base !== original ? [] : suggestions.filter(entry =>
      required.some(file => normalize(file) === normalize(entry.path)));
    proposed.hidden = !reads.length;
    if (reads.length) {
      proposed.append(node('strong', '', t('确认执行时允许读取', 'Allow reading when you confirm')));
      for (const entry of reads) {
        const { path, directory, remembered, blocked } = entry;
        const box = node('input');
        box.type = 'checkbox';
        box.checked = !blocked && !declined.has(normalize(path));
        box.disabled = Boolean(blocked);
        box.addEventListener('change', () => {
          if (box.checked) declined.delete(normalize(path));
          else declined.add(normalize(path));
          rememberDraft();
          remember.checked = false;
          updateRemember();
          inputsChanged();
        });
        const row = node('label', 'scope-item');
        const label = directory ? t('只读目录（含子目录）', 'Read-only folder (including subfolders)') : t('只读文件', 'Read-only file');
        const status = blocked ? t(' · 已阻止，请先在「授权管理」撤销', ' · Blocked. Revoke in Permissions first.')
          : remembered ? t(' · 项目已记住', ' · Remembered for this project') : '';
        row.append(box, node('span', '', label + ' · ' + path + status));
        proposed.append(row);
        checks.set(path, box);
        display.delete(normalize(path));
      }
      proposed.append(rememberRow);
      if (reads.some(entry => entry.blocked)) {
        proposed.append(action(t('重新检查权限', 'Recheck permissions'), 'choice-link', recheckReads));
      }
    }
    remember.checked = false;
    updateRemember();
    const files = [...display.values()];
    for (const path of files) {
      const box = node('input');
      box.type = 'checkbox';
      box.addEventListener('change', inputsChanged);
      const row = node('label', 'scope-item');
      row.append(box, node('span', '', path));
      checks.set(path, box);
      list.append(row);
    }
    checkInputs();
    extras.open = files.length > 0;
    if (files.length || (!access.initial && !reads.length && folders.length) || pending) settings.open = true;
    const warnings = [];
    if (pending && access.previewError) warnings.push(access.previewError);
    if (strictConflict) warnings.push(t('严格模式无法读取工作目录外的必要输入，请调整工作目录或权限模式。',
      'Strict mode blocks required inputs outside the working folder. Change the folder or permission mode.'));
    else if (files.length) warnings.push(t('方案涉及工作目录外的路径。请核对工程目录和只读输入。',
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
  input.addEventListener('input', inputsChanged);
  mode.addEventListener('change', () => { describe(); draw(); });
  describe();
  return {
    root,
    checkEngine,
    busy(value) {
      for (const control of root.querySelectorAll('input, select, button, textarea')) control.disabled = value;
      for (const entry of reads) if (entry.blocked) checks.get(entry.path).disabled = true;
    },
    ready: () => !pending && !inspecting && !strictConflict && missing.hidden && !reads.some(entry => entry.blocked) &&
      (!current.checkApproval || approval.checked),
    workspace: () => current.workspace,
    value() {
      const readPreview = selectedReads().map(({ path, directory }) => ({ path, directory }));
      return { workspace: current.workspace, permissionMode: mode.value, readPaths: readPaths(),
        ...(readPreview.length && { readPreview }),
        ...(readPreview.length && mode.value === 'smart' && !rememberRow.hidden && remember.checked && { rememberReads: true }),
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
  if (info.sandbox) root.append(node('strong', '', t('请求更改沙箱权限 · ', 'Requested sandbox access · ') + info.sandbox));
  if (!info.command && info.title && !info.paths.some(path => info.title.endsWith(path))) {
    root.append(node('div', '', info.title));
  }
  if (info.reason) root.append(node('div', '', t('工具说明 · ', 'Tool description · ') + info.reason));
  for (const path of info.paths) if (path !== info.workspace) root.append(node('code', '', path));
  if (info.command) {
    const code = node('code', '', info.command);
    if (info.command.length > 140 || /[\r\n]/.test(info.command)) {
      const details = node('details', 'permission-command');
      details.open = true;
      details.append(node('summary', '', t('完整命令', 'Full command')), code);
      root.append(details);
    } else root.append(code);
  }
  if (info.rule) {
    root.append(node('div', 'muted', info.rule.kind === 'execute'
      ? t('“总是”只记住本项目中此执行器的这条完整命令。可在「授权管理」撤销。',
        'Always applies to this exact command and executor in this project. Revoke it in Permissions.')
      : t('“总是”只记住本项目对此文件的读取决定。可在「授权管理」撤销。',
        'Always applies to reads of this file in this project. Revoke it in Permissions.')));
    if (info.rule.kind === 'read' && !info.paths.includes(info.rule.value)) root.append(node('code', '', info.rule.value));
  }
  const deadline = new Date(info.expiresAt).toLocaleTimeString();
  root.append(node('div', 'muted', t(deadline + ' 前未确认将拒绝此操作。', 'Automatically denied at ' + deadline + '.')));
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
  if (info.rule) add('block', t('总是拒绝', 'Always deny'), 'utility danger');
  if (info.reusable) add('task', info.kind === 'read'
    ? t('本次任务允许读取此文件', 'Allow this file for this task') : t('本次任务允许', 'Allow for this task'), 'utility');
  if (info.rule) add('always', t('总是允许', 'Always allow'), 'utility');
  add('once', t('仅允许一次', 'Allow once'), 'primary');
  host.replaceChildren(root);
  host.hidden = false;
}
