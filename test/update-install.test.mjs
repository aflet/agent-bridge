import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { installArchive } from '../src/update-install.mjs';

const id = 'opencode-executor';
const currentVersion = '4.4.0-rc.1';
const version = '4.4.0';
const manifest = (v) => ({ name: id, displayName: 'Agent Bridge', version: v });
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const script = fs.readFileSync(new URL('../scripts/package.ps1', import.meta.url), 'utf8');
const block = script.match(/\$files = @\(([^)]+)\)/)[1].replace('$doc', "'Agent Bridge 安装与使用.md'");
const files = Array.from(block.matchAll(/'([^']+)'/g), ([, file]) => file);
assert.equal(files.length, 20);

// Small synthetic fixtures only. No build or package script is executed.
function zip({ patch = () => {}, list = files, info = manifest(version) } = {}) {
  const chunks = [];
  const records = [];
  let offset = 0;
  for (const [i, file] of list.entries()) {
    const name = Buffer.from(id + '/' + file);
    const data = Buffer.from(file === 'plugin.json' ? JSON.stringify(info) : 'next ' + file);
    const bytes = deflateRawSync(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(2048, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(bytes.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4, 28);
    central.writeUInt32LE(offset, 42);
    const alt = Buffer.from(name);
    if (i === 1) patch({ local, central, bytes, alt });
    chunks.push(local, alt, bytes);
    records.push(central, name);
    offset += local.length + alt.length + bytes.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(list.length, 8);
  end.writeUInt16LE(list.length, 10);
  const directory = Buffer.concat(records);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, directory, end]);
}

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-install-'));
  t.after(() => {
    assert.equal(path.dirname(base), path.resolve(os.tmpdir()));
    assert.match(path.basename(base), /^bridge-install-[a-z0-9]+$/i);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  const real = path.join(base, '模拟磁盘');
  const home = path.join(base, '.gemini');
  fs.mkdirSync(real);
  fs.symlinkSync(real, home, 'junction');
  const pluginRoot = path.join(home, 'config', 'plugins', id);
  const dataRoot = path.join(home, 'antigravity', 'plugin_data', id);
  const backups = path.join(real, 'plugin_backups');
  fs.mkdirSync(path.join(dataRoot, 'jobs', 'old'), { recursive: true });
  fs.writeFileSync(path.join(dataRoot, 'jobs', 'old', 'result.json'), 'history');
  fs.writeFileSync(path.join(dataRoot, 'preferences.json'), 'preferences');
  fs.writeFileSync(path.join(dataRoot, 'update.lock'), 'active');
  const previous = (file) => file === 'plugin.json' ? JSON.stringify(manifest(currentVersion)) : 'previous ' + file;
  for (const name of files) {
    const target = path.join(pluginRoot, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, previous(name));
  }
  const archive = path.join(base, 'Agent Bridge.zip');
  function options(bytes = zip()) {
    fs.writeFileSync(archive, bytes);
    return { archive, sha256: hash(bytes), pluginRoot, dataRoot, currentVersion, version, busy: () => false };
  }
  const prior = (root = pluginRoot) => {
    for (const name of files) assert.equal(fs.readFileSync(path.join(root, name), 'utf8'), previous(name));
  };
  return { base, home, real, pluginRoot, dataRoot, backups, options, prior };
}

test('安装支持 .gemini 联接和预发布转正式，原始插件、设置和任务记录可从备份恢复，锁不被复制', async (t) => {
  const f = fixture(t);
  const options = f.options();
  const { backup } = await installArchive(options);
  assert.equal(path.dirname(backup), f.backups);
  assert.deepEqual(fs.readdirSync(backup).sort(), ['data', 'plugin']);
  f.prior(path.join(backup, 'plugin'));
  for (const root of [f.dataRoot, path.join(backup, 'data')]) {
    assert.equal(fs.readFileSync(path.join(root, 'jobs', 'old', 'result.json'), 'utf8'), 'history');
    assert.equal(fs.readFileSync(path.join(root, 'preferences.json'), 'utf8'), 'preferences');
    assert.equal(fs.existsSync(path.join(root, 'update.lock')), root === f.dataRoot);
  }
  for (const name of files) assert.equal(fs.readFileSync(path.join(f.pluginRoot, name), 'utf8'),
    name === 'plugin.json' ? JSON.stringify(manifest(version)) : 'next ' + name);
  assert.equal(hash(fs.readFileSync(options.archive)), options.sha256);
  await assert.rejects(installArchive(options), { code: 'UPDATE_VERSION' });
});

test('哈希、版本、身份、ZIP 目录与文件完整性均在备份或写入前验证', async (t) => {
  const f = fixture(t);
  for (const [patch, code] of [
    [{ sha256: '0'.repeat(64) }, 'UPDATE_HASH'], [{ version: currentVersion }, 'UPDATE_VERSION'],
    [{ version: '4.3.9' }, 'UPDATE_VERSION'], [{ currentVersion: '4.3.0' }, 'UPDATE_VERSION'],
    [{ version: '4.5.0' }, 'UPDATE_VERSION'], [{ version: '../other' }, 'UPDATE_VERSION'],
  ]) await assert.rejects(installArchive({ ...f.options(), ...patch }), { code });
  for (const bytes of [
    zip({ info: { ...manifest(version), name: 'other' } }), zip({ list: files.slice(1) }),
    zip({ list: [...files, 'extra'] }), zip({ list: [...files.slice(1), files[1]] }),
    ...['../outside', 'bundle\\server.mjs', 'LICENSE:alt', 'C:/outside', 'PLUGIN.JSON'].map(
      (name) => zip({ list: [name, ...files.slice(1)] })),
    zip({ patch: ({ alt }) => { alt[0] = 1; } }),
    zip({ patch: ({ bytes }) => { bytes[0] ^= 1; } }),
    zip({ patch: ({ central }) => central.writeUInt32LE(0xa1ff0000, 38) }),
    zip({ patch: ({ central }) => central.writeUInt32LE(0x400, 38) }),
    zip({ patch: ({ central }) => central.writeUInt32LE(0, 42) }),
    zip({ patch: ({ local, central }) => { local.writeUInt32LE(1, 22); central.writeUInt32LE(1, 24); } }),
    zip({ patch: ({ local, central }) => { local.writeUInt32LE(0xffffffff, 22); central.writeUInt32LE(0xffffffff, 24); } }),
    zip().subarray(0, 60), Buffer.from('invalid'),
  ]) await assert.rejects(installArchive(f.options(bytes)), { code: 'UPDATE_ARCHIVE' });
  f.prior();
  assert.equal(fs.existsSync(f.backups), false);
  assert.equal(fs.existsSync(path.join(f.base, 'outside')), false);
});

test('拒绝错误安装位置、额外文件、链接和重叠目录，不进入链接备份数据', async (t) => {
  const f = fixture(t);
  const opts = f.options();
  for (const patch of [{ pluginRoot: f.base }, { dataRoot: f.pluginRoot }, { dataRoot: f.home }]) {
    await assert.rejects(installArchive({ ...opts, ...patch }), { code: 'UPDATE_LOCATION' });
  }
  const extra = path.join(f.pluginRoot, 'user.txt');
  fs.writeFileSync(extra, 'retain');
  await assert.rejects(installArchive(opts), { code: 'UPDATE_LOCATION' });
  assert.equal(fs.readFileSync(extra, 'utf8'), 'retain');
  fs.unlinkSync(extra);
  const linked = path.join(f.base, 'linked');
  fs.linkSync(path.join(f.pluginRoot, 'LICENSE'), linked);
  await assert.rejects(installArchive(opts), { code: 'UPDATE_LOCATION' });
  fs.unlinkSync(linked);
  fs.symlinkSync(f.pluginRoot, path.join(f.dataRoot, 'linked'), 'junction');
  await assert.rejects(installArchive(opts), { code: 'UPDATE_BACKUP' });
  f.prior();
  assert.deepEqual(fs.readdirSync(f.backups), []);
});

test('活动任务和备份期间出现的任务都能阻止安装', async (t) => {
  const f = fixture(t);
  let attempts = 0;
  await assert.rejects(installArchive({ ...f.options(), busy: () => true }), { code: 'UPDATE_BUSY' });
  assert.equal(fs.existsSync(f.backups), false);
  await assert.rejects(installArchive({ ...f.options(), busy: () => ++attempts > 1 }), { code: 'UPDATE_BUSY' });
  assert.deepEqual(fs.readdirSync(f.backups), []);
  f.prior();
});

test('备份复制失败或临时内容与包不一致时保持原插件不动', async (t) => {
  const f = fixture(t);
  const options = f.options();
  const mock = t.mock.method(fs.promises, 'copyFile', async () => { throw new Error('fixture'); });
  await assert.rejects(installArchive(options), { code: 'UPDATE_BACKUP' });
  mock.mock.restore();
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file, data, flags) =>
    write(file, path.basename(file) === 'LICENSE' ? 'truncated' : data, flags));
  await assert.rejects(installArchive(options), { code: 'UPDATE_INSTALL' });
  assert.deepEqual(fs.readdirSync(f.backups), []);
  f.prior();
});

test('目录交换失败时恢复原目录，若原目录无法移回则保留完整备份并报告位置', async (t) => {
  for (const blocked of [false, true]) {
    const f = fixture(t);
    const rename = fs.renameSync;
    const mock = t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.basename(from) === 'staged' || (blocked && path.basename(from) === 'plugin')) throw new Error('blocked');
      return rename(from, to);
    });
    await assert.rejects(installArchive(f.options()), (error) => {
      assert.equal(error.code, blocked ? 'UPDATE_ROLLBACK' : 'UPDATE_INSTALL');
      if (blocked) f.prior(path.join(error.backup, 'plugin'));
      else f.prior();
      return true;
    });
    mock.mock.restore();
  }
});

test('Windows 目录被占用时逐文件替换，清单最后写入，文件被占用时回滚全部已替换内容', async (t) => {
  for (const blocked of [false, true]) {
    const f = fixture(t);
    const rename = fs.renameSync;
    const changes = [];
    const mock = t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.basename(from) === id) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      if (blocked && path.basename(from) === 'server.mjs') throw new Error('blocked');
      changes.push(path.basename(to));
      return rename(from, to);
    });
    if (blocked) {
      await assert.rejects(installArchive(f.options()), { code: 'UPDATE_INSTALL' });
      assert.ok(changes.length > 0);
      assert.ok(!changes.includes('plugin.json'));
      f.prior();
    } else {
      const { backup } = await installArchive(f.options());
      f.prior(path.join(backup, 'plugin'));
      assert.equal(changes.length, files.length);
      assert.equal(changes.at(-1), 'plugin.json');
      assert.deepEqual(fs.readdirSync(backup).sort(), ['data', 'plugin']);
    }
    mock.mock.restore();
  }
});
