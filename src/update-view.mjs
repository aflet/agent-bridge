import { locale, t } from './i18n.mjs';

// All update actions go to the local panel tool. Release notes are display-only.
export function updateView(request) {
  const field = (id) => document.getElementById('update-' + id);
  const version = document.getElementById('plugin-version');
  const badge = field('badge');
  const box = field('panel');
  const automatic = field('automatic');
  const channel = field('channel');
  const check = field('check');
  const install = field('install');
  const release = field('release');
  const confirm = field('confirm');
  let panel, state, busy, failure, armed;
  let generation = 0;
  let visible = false;
  let started = false;
  let upgrade;

  function showUpgrade() {
    field('success').hidden = !visible || !upgrade;
    const text = upgrade ? t('升级成功 · ', 'Upgrade successful · ') + upgrade : '';
    const notice = field('success-text');
    if (notice.textContent !== text) notice.textContent = text;
  }

  function message(available, error) {
    if (busy === 'install') return t('正在备份并安装…', 'Backing up and installing…');
    if (busy === 'configure') return t('正在保存更新设置…', 'Saving update settings…');
    if (busy) return t('正在检查更新…', 'Checking for updates…');
    if (error) return error;
    if (state?.installed) return t('已安装 v', 'Installed v') + state.installed +
      t('。请在方便时重载窗口或重启客户端以生效。', '. Reload the window or restart the app when ready.');
    if (available) return t('发现新版本 v', 'New version available · v') + available.version;
    return state?.checkedAt ? t('当前通道已是最新版本', 'Up to date on this channel') :
      t('尚未检查更新', 'No checks yet');
  }

  function render() {
    showUpgrade();
    const error = state?.error || (failure === 'install'
      ? t('无法确认安装结果，请重新检查更新。', 'Installation could not be confirmed. Check for updates again.')
      : failure === 'configure' ? t('更新设置未保存，请重试。', 'Could not save update settings. Try again.')
        : failure && t('无法检查更新，请稍后重试。', 'Could not check for updates. Try again later.'));
    const available = !error && !state?.installed && state?.available;
    const pending = Boolean(state?.installed);
    badge.hidden = !available && !pending;
    badge.dataset.pending = String(pending);
    badge.textContent = pending ? t('待重载', 'Reload needed')
      : busy === 'install' ? t('安装中…', 'Installing…')
        : available ? '↑ v' + available.version : '';
    version.disabled = !panel;
    version.dataset.update = String(!badge.hidden);
    version.setAttribute('aria-expanded', String(!box.hidden));
    const title = t('插件更新', 'Plugin updates');
    version.title = badge.hidden ? title : message(available, error);
    version.setAttribute('aria-label', [title, state?.current && 'v' + state.current,
      !badge.hidden && version.title].filter(Boolean).join(' · '));
    if (box.hidden) return;
    const status = field('status');
    status.textContent = message(available, error);
    status.dataset.level = busy ? 'active' : error ? 'error' : state?.installed ? 'ok' : '';
    const checked = field('checked');
    checked.hidden = !state?.checkedAt;
    checked.textContent = checked.hidden ? '' : t('上次检查 ', 'Last checked ') +
      new Date(state.checkedAt).toLocaleString(locale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const backup = field('backup');
    backup.hidden = !state?.backup;
    backup.textContent = backup.hidden ? '' : t('备份位置 · ', 'Backup · ') + state.backup;
    const notes = field('notes');
    const text = available?.notes || '';
    release.hidden = !text;
    if (text !== notes.textContent) {
      release.open = false;
      notes.textContent = text;
    }
    if (busy !== 'configure') {
      automatic.checked = state?.automatic ?? true;
      channel.value = state?.channel ?? 'stable';
    }
    channel.disabled = automatic.disabled = !state || Boolean(busy || armed || state.installed);
    check.disabled = Boolean(busy || armed);
    install.hidden = !available;
    install.disabled = !available || Boolean(busy || armed);
    install.textContent = available ? t('立即更新', 'Update now') : '';
    field('actions').hidden = Boolean(armed);
    field('confirmation').hidden = confirm.disabled = !armed;
    field('prompt').textContent = armed ? t('安装 v', 'Install v') + armed +
      t('？安装前会备份当前版本。不会自动重启，请稍后手动重载窗口或重启客户端。',
        '? The current version will be backed up first. The app stays open. Reload the window or restart the app when ready.') : '';
  }

  async function run(action, changes = {}) {
    if (!panel || busy) return;
    const current = generation;
    busy = action;
    armed = failure = undefined;
    render();
    let recheck = false;
    try {
      const result = await request('opencode_update', { panel, action, ...changes },
        { timeout: action === 'install' ? 120_000 : 30_000 });
      if (current !== generation) return;
      if (!['stable', 'beta'].includes(result.channel) || typeof result.automatic !== 'boolean' ||
          (result.available && (typeof result.available.version !== 'string' || !result.available.version))) {
        throw new Error('Invalid update response');
      }
      state = result;
      // Only a newly running version can confirm activation. Keep the one-time
      // notice separate from subsequent checks and pending installations.
      if (upgrade === undefined && result.upgradedFrom && result.current && result.current !== result.upgradedFrom) {
        upgrade = 'v' + result.upgradedFrom + ' → v' + result.current;
      }
      if (!state.error && action === 'configure') {
        if (Object.entries(changes).some(([key, value]) => state[key] !== value)) failure = action;
        else recheck = Boolean(changes.channel);
      }
      if (action === 'install' && !state.error && state.installed !== changes.version) failure = action;
    } catch {
      if (current === generation) failure = action;
    } finally {
      if (current === generation) {
        busy = undefined;
        render();
      }
    }
    if (recheck) await run('check');
  }

  function close() {
    armed = undefined;
    box.hidden = true;
    release.open = false;
    render();
  }
  version.addEventListener('click', () => {
    if (!panel) return;
    if (!box.hidden) return close();
    box.hidden = false;
    started = true;
    render();
    // Keep recovery instructions and the backup location available on reopen.
    if (state?.error && state?.backup) return;
    if (!busy) return run(state?.installed ? 'status' : 'check');
  });
  field('close').addEventListener('click', () => { close(); version.focus(); });
  field('dismiss').addEventListener('click', () => {
    upgrade = null;
    showUpgrade();
    version.focus();
  });
  box.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { close(); version.focus(); }
  });
  check.addEventListener('click', () => {
    if (!box.hidden && !check.disabled) return run('check');
  });
  automatic.addEventListener('change', () => {
    if (!box.hidden && !automatic.disabled && automatic.checked !== state.automatic) {
      return run('configure', { automatic: automatic.checked });
    }
  });
  channel.addEventListener('change', () => {
    if (!box.hidden && !channel.disabled && channel.value !== state.channel) {
      return run('configure', { channel: channel.value });
    }
  });
  install.addEventListener('click', () => {
    if (box.hidden || install.disabled || !state?.available) return;
    armed = state.available.version;
    render();
    field('cancel').focus();
  });
  field('cancel').addEventListener('click', () => {
    if (!armed) return;
    armed = undefined;
    render();
    install.focus();
  });
  confirm.addEventListener('click', () => {
    if (!box.hidden && armed && armed === state?.available?.version) return run('install', { version: armed });
  });

  function auto() {
    if (!panel || started || !visible || document.hidden) return;
    started = true;
    void run('auto');
  }
  document.addEventListener('visibilitychange', auto);
  function setVisible(value) {
    visible = value;
    showUpgrade();
    if (visible) auto();
    else close();
  }
  function reset(id) {
    if (panel !== id || !id) {
      ++generation;
      panel = id;
      state = busy = failure = upgrade = undefined;
      started = false;
    }
    close();
    setVisible(Boolean(id));
  }
  return { reset, setVisible, relocalize: render };
}
