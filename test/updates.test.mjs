import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { scenario, plugin, read } from './helpers.mjs';
import { validVersion, compareVersions, findRelease, downloadRelease, archiveLimit } from '../src/update-release.mjs';
import { updateController, updateLocked, tasksBusy } from '../src/updates.mjs';

const latest = 'https://github.com/aflet/antigravity-agent-bridge/releases/latest/download/agent-bridge.json';
const payload = Buffer.from('verified ZIP');
const sha256 = createHash('sha256').update(payload).digest('hex');
const stable = { version: '4.4.0', notes: '<b>English</b>\n中文', sha256 };
const preview = { ...stable, version: '4.4.1-beta.10' };
const offer = { version: stable.version, notes: stable.notes };
const response = (data = stable) => Response.json(data);
const feed = (...tags) => new Response('<feed xmlns="http://www.w3.org/2005/Atom">' + tags.map(
  v => '<entry><id>tag:github.com,2008:Repository/1234/v' + v + '</id></entry>').join('') + '</feed>');
function fixture(t, overrides = {}) {
  const { data, workspace } = scenario(t);
  const opts = { dataRoot: data, pluginRoot: workspace, current: '4.4.0-rc.1', ...overrides };
  return { data, workspace, update: updateController(opts), reopen: () => updateController(opts) };
}

test('版本按数字分段排列，正式版高于同版 RC 和 Beta', () => {
  const versions = ['4.4.0-beta.1', '4.4.0-beta.10', '4.4.0-rc.1', '4.4.0', '4.4.1-beta.1', '4.10.0', '12.0.0'];
  assert.deepEqual(versions.toReversed().sort(compareVersions), versions);
  assert.equal(compareVersions('4.4.0', '4.4.0'), 0);
  for (const text of ['04.4.0', '4.4', '4.4.0-dev.1', '4.4.0-rc.01', '../4.4.0', 1, '4.4.0\n']) assert.equal(validVersion(text), false);
});

test('稳定版只访问固定仓库，允许官方资产重定向，无用户身份、任务或请求正文', async () => {
  const calls = [];
  const request = async (url, options) => {
    calls.push(url);
    assert.equal(options.redirect, 'manual');
    assert.equal(options.credentials, 'omit');
    assert.deepEqual(Object.keys(options.headers), ['User-Agent']);
    assert.equal(options.body, undefined);
    if (url === latest) return Response.redirect('https://github.com/aflet/antigravity-agent-bridge/releases/download/v4.4.0/agent-bridge.json');
    if (url.endsWith('.json')) return Response.redirect('https://release-assets.githubusercontent.com/assets/file');
    if (url.endsWith('.zip')) return new Response(payload);
    return response();
  };
  const release = await findRelease('stable', request);
  assert.deepEqual(release, stable);
  assert.deepEqual(await downloadRelease(release, request), payload);
  assert.equal(calls[0], latest);
  assert.equal(calls.at(-1), 'https://github.com/aflet/antigravity-agent-bridge/releases/download/v4.4.0/Agent-Bridge-4.4.0.zip');
  assert.equal(calls.length, 4);
});

test('拒绝异常来源、元数据、重定向循环、内容过大和校验不符', async () => {
  for (const url of ['http://github.com/aflet/antigravity-agent-bridge/releases/t', 'https://github.com/example/repo/releases/t',
    'https://example.org/asset', 'https://user@github.com/aflet/antigravity-agent-bridge/releases/x', latest]) {
    await assert.rejects(findRelease('stable', async () => Response.redirect(url)), { code: 'UPDATE_SOURCE' });
  }
  for (const data of [preview, { ...stable, sha256: 'bad' }, { ...stable, notes: [] }, { ...stable, version: 'latest' }]) {
    await assert.rejects(findRelease('stable', async () => response(data)), { code: 'UPDATE_MANIFEST' });
  }
  await assert.rejects(findRelease('stable', async () => new Response('x'.repeat(65537))), { code: 'UPDATE_SIZE' });
  await assert.rejects(downloadRelease(stable, async () => new Response(payload, { headers: { 'content-length': archiveLimit + 1 } })),
    { code: 'UPDATE_SIZE' });
  await assert.rejects(downloadRelease(stable, async () => new Response('different')), { code: 'UPDATE_HASH' });
});

test('Beta 通道读发行记录，选较新的候选版，正式版发布后优先正式版', async () => {
  let published = stable;
  const query = () => findRelease('beta', async url => {
    if (url === latest) return published ? response(published) : new Response(null, { status: 404 });
    if (url.endsWith('.atom')) return feed('4.4.0', '4.4.1-beta.2', '4.4.1-beta.10', 'invalid', '4.4.0-rc.1');
    assert.ok(url.endsWith('/download/v4.4.1-beta.10/agent-bridge.json'));
    return response(preview);
  });
  assert.deepEqual(await query(), preview);
  published = undefined;
  assert.deepEqual(await query(), preview);
  published = { ...stable, version: '4.4.1' };
  assert.deepEqual(await query(), published);
});

test('每日一次自动检查，重开复用、手动刷新、关闭检查和切换通道相互独立', async t => {
  let today = new Date(2026, 11, 16, 23, 59).getTime();
  const calls = [];
  const { update, reopen } = fixture(t, { now: () => today,
    request: async url => { calls.push(url); return response(); } });
  const auto = { action: 'auto' };
  assert.equal((await update({ action: 'status' })).automatic, true);
  assert.deepEqual(calls, []);
  const [first, second] = await Promise.all([update(auto), update(auto)]);
  assert.deepEqual(first.available, offer);
  assert.deepEqual(first, second);
  assert.deepEqual(await reopen()(auto), first);
  assert.equal(calls.length, 1);
  today += 120000;
  await update(auto);
  assert.equal(calls.length, 2);
  await update({ action: 'configure', automatic: false });
  today += 86400000;
  assert.equal((await reopen()(auto)).automatic, false);
  assert.equal(calls.length, 2);
  await update({ action: 'check' });
  assert.equal(calls.length, 3);
  const changed = await update({ action: 'configure', channel: 'beta' });
  assert.equal(changed.available, undefined);
  assert.equal(changed.checkedAt, undefined);
  assert.equal((await reopen()(auto)).channel, 'beta');
  assert.equal(calls.length, 3);
});

test('故障和过时响应不误报最新或覆盖新通道，手动请求可恢复', async t => {
  let count = 0, release;
  const { update, reopen } = fixture(t, { language: () => 'en', request: async () => {
    count++;
    if (count === 1) throw new Error('offline');
    if (count === 2) return new Promise(resolve => release = resolve);
    return response();
  } });
  const state = await update({ action: 'auto' });
  assert.match(state.error, /GitHub/);
  assert.equal((await reopen()({ action: 'auto' })).error, state.error);
  assert.equal(count, 1);
  const pending = update({ action: 'check' });
  await update({ action: 'configure', channel: 'beta' });
  release(response());
  assert.equal((await pending).available, undefined);
  await update({ action: 'configure', channel: 'stable' });
  assert.deepEqual((await update({ action: 'check' })).available, offer);
});

test('安装必须先有更高版本的明确候选，二次核对摘要，忙碌时不装', async t => {
  let item = stable, busy = false, downloads = 0;
  const { update } = fixture(t, { busy: () => busy, request: async url => {
    if (url.endsWith('.zip')) { downloads++; busy = true; return new Response(payload); }
    return response(item);
  } });
  const install = { action: 'install', version: '4.4.0' };
  assert.match((await update(install)).error, /重新检查/);
  assert.deepEqual((await update({ action: 'check' })).available, offer);
  assert.ok((await update({ ...install, version: '4.4.1' })).error);
  item = { ...stable, sha256: 'a'.repeat(64) };
  assert.match((await update(install)).error, /重新检查/);
  assert.equal(downloads, 0);
  item = stable;
  assert.match((await update(install)).error, /任务/);
  assert.match((await update(install)).error, /任务/);
  assert.equal(downloads, 1);
  for (const current of ['4.4.0', '4.4.1']) {
    const same = fixture(t, { current, request: async () => response() }).update;
    assert.equal((await same({ action: 'check' })).available, undefined);
    assert.match((await same(install)).error, /重新检查/);
  }
});

test('确认后仅安装一次，安装期间互斥，结束后清除临时文件并提示重载', async t => {
  let archive, finish, signal, requests = 0;
  const started = new Promise(resolve => signal = resolve);
  const { data, workspace, update, reopen } = fixture(t, {
    request: async url => { requests++; return url.endsWith('.zip') ? new Response(payload) : response(); },
    install: async args => {
      archive = args.archive;
      assert.deepEqual(fs.readFileSync(archive), payload);
      assert.equal(args.version, '4.4.0');
      assert.equal(args.currentVersion, '4.4.0-rc.1');
      assert.equal(args.sha256, sha256);
      signal();
      return new Promise(resolve => finish = resolve);
    },
  });
  await update({ action: 'check' });
  const args = { action: 'install', version: stable.version };
  const pending = update(args);
  await started;
  assert.equal(updateLocked(data), true);
  assert.match((await reopen()(args)).error, /窗口/);
  finish({ backup: 'local' });
  assert.equal((await pending).backup, 'local');
  assert.equal(updateLocked(data), false);
  assert.equal(fs.existsSync(archive), false);
  assert.equal((await update(args)).installed, '4.4.0');
  fs.writeFileSync(path.join(workspace, 'plugin.json'), '{"version":"4.4.0"}');
  assert.equal((await reopen()({ action: 'auto' })).installed, '4.4.0');
  const activated = updateController({ current: stable.version, pluginRoot: workspace, dataRoot: data,
    request: async () => { throw new Error('offline'); } });
  assert.equal((await activated({ action: 'status' })).upgradedFrom, undefined);
  assert.equal((await activated({ action: 'auto' })).upgradedFrom, '4.4.0-rc.1');
  assert.equal((await activated({ action: 'auto' })).upgradedFrom, undefined);
  assert.equal(requests, 3);
});

test('安装失败释放锁并保留恢复位置，后台任务包括尚未启动的任务', async t => {
  const { update, data } = fixture(t, {
    request: async url => url.endsWith('.zip') ? new Response(payload) : response(),
    install: async () => { throw Object.assign(new Error('untrusted'), { code: 'UPDATE_ROLLBACK', backup: 'backup' }); },
  });
  await update({ action: 'check' });
  const result = await update({ action: 'install', version: stable.version });
  assert.equal(result.backup, 'backup');
  assert.match(result.error, /备份/);
  assert.equal(updateLocked(data), false);
  const job = path.join(data, 'jobs', randomUUID());
  fs.mkdirSync(job, { recursive: true });
  assert.ok(tasksBusy(data));
  fs.writeFileSync(path.join(job, 'decision'), 'execute');
  assert.ok(tasksBusy(data));
  fs.writeFileSync(path.join(job, 'result.json'), '{}');
  assert.equal(tasksBusy(data), false);
});

test('更新工具限制在当前侧栏，偏好跨进程保留，安装期间不创建交接任务', async t => {
  const s = scenario(t);
  const a = await s.start();
  const b = await s.start();
  assert.equal((await a.call('update', { action: 'status', panel: b.panel })).isError, true);
  const settings = (await a.call('update', { action: 'configure', panel: a.panel, automatic: false })).structuredContent;
  assert.equal(settings.current, read(path.join(plugin, 'plugin.json')).version);
  assert.equal(settings.automatic, false);
  assert.equal((await b.call('update', { action: 'auto', panel: b.panel })).structuredContent.automatic, false);
  await a.settings({ enabled: true });
  fs.writeFileSync(path.join(s.data, 'update.lock'), JSON.stringify({ pid: process.pid }));
  assert.equal((await a.delegate('no tasks')).isError, true);
  assert.equal(s.jobs().length, 0);
});
