import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { setLanguage } from '../src/i18n.mjs';
import { updateView } from '../src/update-view.mjs';

const state = { current: '4.4.0-rc.1', channel: 'stable', automatic: true, checkedAt: 1_780_000_000_000 };
const available = { version: '4.4.0', notes: '<button>run()</button>\n[docs](https://example.org/)' };

async function setup(t, handler) {
  class Element {
    dataset = {};
    listeners = {};
    focus() { this.focused = true; }
    addEventListener(type, callback) { this.listeners[type] = callback; }
    setAttribute(key, value) { this[key] = value; }
    set innerHTML(value) { assert.fail('Release notes must be plain text'); }
  }
  const elements = new Map();
  const get = (key) => {
    if (!elements.has(key)) elements.set(key, new Element());
    return elements.get(key);
  };
  const previous = globalThis.document;
  globalThis.document = Object.assign(new Element(), { getElementById: get, hidden: false });
  t.after(() => {
    if (previous) globalThis.document = previous;
    else delete globalThis.document;
    setLanguage('zh-CN');
  });
  const requests = [];
  const view = updateView(async (name, args) => {
    requests.push({ name, ...args });
    return handler(args);
  });
  view.reset('panel');
  await flush();
  const field = (id) => get(id === 'version' ? 'plugin-version' : 'update-' + id);
  const click = (id) => field(id).listeners.click();
  const change = (id, value) => {
    field(id)[id === 'automatic' ? 'checked' : 'value'] = value;
    return field(id).listeners.change();
  };
  return { view, field, click, change, requests };
}

test('收起时显示目标版本，检查失败或已是最新时清除，点击版本只检查不安装', async (t) => {
  let result = { ...state, available };
  const { field, click, requests, view } = await setup(t, () => result);
  assert.ok(field('panel').hidden);
  assert.equal(field('badge').hidden, false);
  assert.equal(field('badge').textContent, '↑ v4.4.0');
  assert.match(field('version')['aria-label'], /v4\.4\.0-rc\.1.*发现新版本 v4\.4\.0/);
  await click('version');
  assert.equal(field('install').textContent, '立即更新');
  setLanguage('en');
  view.relocalize();
  assert.equal(field('install').textContent, 'Update now');
  assert.match(field('version').title, /New version available.*4\.4\.0/);
  await click('close');
  assert.equal(field('badge').hidden, false);
  result = { ...state, available, error: 'Offline' };
  await click('version');
  assert.ok(field('badge').hidden);
  assert.equal(field('badge').textContent, '');
  result = state;
  await click('check');
  assert.ok(field('badge').hidden);
  assert.equal(field('version').title, 'Plugin updates');
  assert.deepEqual(requests.map(item => item.action), ['auto', 'check', 'check', 'check']);
});

test('升级生效后标题下单独显示一次成功提示，切换语言与重新检查时保留，关闭后不再出现', async (t) => {
  let announce = true;
  const { field, click, view, requests } = await setup(t, () => ({
    ...state, current: '4.4.0', ...(announce && { upgradedFrom: '4.4.0-rc.1' }),
  }));
  assert.equal(field('panel').hidden, true);
  assert.equal(field('success').hidden, false);
  assert.equal(field('badge').hidden, true);
  assert.equal(field('success-text').textContent, '升级成功 · v4.4.0-rc.1 → v4.4.0');
  announce = false;
  await click('version');
  await click('check');
  await click('close');
  view.setVisible(false);
  assert.equal(field('success').hidden, true);
  view.setVisible(true);
  setLanguage('en');
  view.relocalize();
  assert.equal(field('success').hidden, false);
  assert.equal(field('success-text').textContent, 'Upgrade successful · v4.4.0-rc.1 → v4.4.0');
  await click('dismiss');
  assert.equal(field('success').hidden, true);
  announce = true;
  await click('version');
  assert.equal(field('success').hidden, true);
  assert.deepEqual(requests.map(item => item.action), ['auto', 'check', 'check', 'check']);
});

test('每日开关只发送单个字段，切换通道先保存再查询，网络失败与旧服务忽略写入均回退', async (t) => {
  let fail;
  const saved = { ...state };
  const { field, click, change, requests } = await setup(t, ({ action, channel, automatic }) => {
    if (action === 'configure') {
      if (fail === 'network') throw new Error('local connection details');
      if (fail !== 'ignore') {
        if (channel) saved.channel = channel;
        if (automatic != null) saved.automatic = automatic;
      }
    }
    return { ...saved, ...(saved.channel === 'beta' && { available }) };
  });
  assert.equal(field('panel').hidden, true);
  await click('version');
  assert.match(field('status').textContent, /最新/);
  assert.match(field('checked').textContent, /上次检查/);
  await change('automatic', false);
  assert.equal(field('automatic').checked, false);
  await change('channel', 'beta');
  assert.equal(field('channel').value, 'beta');
  assert.equal(field('install').hidden, false);
  assert.equal(field('notes').textContent, available.notes);
  assert.equal(field('release').open, false);
  assert.deepEqual(requests, [
    { action: 'auto' }, { action: 'check' }, { action: 'configure', automatic: false },
    { action: 'configure', channel: 'beta' }, { action: 'check' },
  ].map(args => ({ name: 'opencode_update', panel: 'panel', ...args })));
  for (fail of ['network', 'ignore']) {
    await change('channel', 'stable');
    assert.equal(field('channel').value, 'beta');
    assert.match(field('status').textContent, /未保存/);
    assert.equal(field('install').hidden, true);
    assert.equal(requests.at(-1).action, 'configure');
  }
});

test('安装需确认目标版本，取消、关闭和重复点击不会重复安装，成功后只提示手动重载并显示备份', async (t) => {
  let complete;
  const installed = { ...state, installed: available.version, backup: 'D:\\备份目录' };
  const { field, click, requests, view } = await setup(t, ({ action }) => {
    if (action === 'install') return new Promise(resolve => { complete = resolve; });
    return action === 'status' ? installed : { ...state, available };
  });
  await click('version');
  assert.equal(field('version')['aria-expanded'], 'true');
  await click('install');
  assert.equal(field('confirmation').hidden, false);
  assert.match(field('prompt').textContent, /4\.4\.0.*备份.*不会自动重启/);
  assert.ok(field('channel').disabled && field('check').disabled && field('automatic').disabled);
  await click('cancel');
  await click('confirm');
  await click('install');
  field('panel').listeners.keydown({ key: 'Escape' });
  await click('confirm');
  assert.equal(field('version')['aria-expanded'], 'false');
  await click('version');
  assert.equal(field('confirmation').hidden, true);
  assert.equal(requests.length, 3);
  await click('install');
  const pending = click('confirm');
  assert.match(field('status').textContent, /正在备份/);
  await click('confirm');
  await click('close');
  assert.equal(field('badge').textContent, '安装中…');
  await click('version');
  await click('check');
  assert.deepEqual(requests.slice(3), [{ name: 'opencode_update', panel: 'panel', action: 'install', version: available.version }]);
  complete(installed);
  await pending;
  assert.equal(field('install').hidden, true);
  assert.match(field('status').textContent, /已安装 v4\.4\.0.*重载/);
  assert.equal(field('success').hidden, true);
  assert.ok(field('channel').disabled && field('automatic').disabled);
  assert.ok(field('backup').textContent.includes(installed.backup));
  await click('close');
  assert.equal(field('badge').textContent, '待重载');
  assert.equal(field('badge').dataset.pending, 'true');
  setLanguage('en');
  view.relocalize();
  assert.equal(field('badge').textContent, 'Reload needed');
  assert.match(field('version').title, /Installed v4\.4\.0/);
  await click('version');
  assert.equal(requests.at(-1).action, 'status');
});

test('恢复不完整时关闭再打开仍能查看备份位置，不自动覆盖恢复提示', async (t) => {
  const { field, click, requests } = await setup(t, ({ action }) => action === 'install'
    ? { ...state, error: '请从备份恢复插件。', backup: 'D:\\恢复目录' }
    : { ...state, available });
  await click('version');
  await click('install');
  await click('confirm');
  await click('close');
  await click('version');
  assert.match(field('status').textContent, /备份恢复/);
  assert.match(field('backup').textContent, /恢复目录/);
  assert.equal(requests.at(-1).action, 'install');
});

test('后台检查与手动检查去重，任务繁忙和超时只提示错误，安装结果不确定时不可直接重试', async (t) => {
  let finish, timeout;
  const { field, click, requests, view } = await setup(t, ({ action }) => {
    if (action === 'auto') return new Promise(resolve => { finish = resolve; });
    if (action === 'install') {
      if (timeout) throw new Error('timeout');
      return { ...state, available, error: '任务繁忙，请稍后重试。' };
    }
    return { ...state, available };
  });
  await click('version');
  await click('check');
  assert.equal(requests.length, 1);
  assert.equal(field('check').disabled, true);
  finish({ ...state, available });
  await flush();
  await click('install');
  await click('confirm');
  assert.match(field('status').textContent, /任务繁忙/);
  assert.equal(field('install').hidden, true);
  await click('check');
  timeout = true;
  await click('install');
  await click('confirm');
  setLanguage('en');
  view.relocalize();
  assert.match(field('status').textContent, /could not be confirmed/);
  assert.equal(field('install').disabled, true);
  assert.deepEqual(requests.map(item => item.action), ['auto', 'install', 'check', 'install']);
});

test('旧面板的异步保存完成后不会给新面板发起检查或替换其配置', async (t) => {
  let complete;
  const { view, change, click, field, requests } = await setup(t, ({ action, panel }) => {
    if (action === 'configure') return new Promise(resolve => { complete = resolve; });
    return { ...state, automatic: panel === 'panel' };
  });
  await click('version');
  const pending = change('channel', 'beta');
  view.reset('next');
  await flush();
  await click('version');
  complete({ ...state, channel: 'beta' });
  await pending;
  assert.equal(field('automatic').checked, false);
  assert.equal(field('channel').value, 'stable');
  assert.deepEqual(requests.filter(item => item.panel === 'next').map(item => item.action), ['auto', 'check']);
});
