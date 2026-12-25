import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { archiveLimit as maxZip, compareVersions, updateError, validVersion } from './update-release.mjs';

// Keep this list in step with scripts/package.ps1. The manifest is the commit
// marker when a Windows host holds the installation directory open.
const plugin = 'opencode-executor';
const files = [
  'mcp_config.json', 'hooks.json', 'assets/logo.svg',
  'bundle/server.mjs', 'bundle/worker.mjs', 'bundle/card.html', 'bundle/file-delivery-hook.mjs',
  'rules/opencode-delegation.md', 'scripts/default-routing.mjs',
  'skills/opencode-execute/SKILL.md', 'skills/bridge-session/SKILL.md',
  'skills/opencode-execute/scripts/run-opencode.ps1',
  'skills/opencode-execute/guard/index.js', 'skills/opencode-execute/guard/test-writes.mjs',
  'skills/opencode-execute/guard/dsh.mjs', 'Agent Bridge 安装与使用.md',
  'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.txt', 'plugin.json',
];
const folders = new Set(files.flatMap((file) => {
  const parts = file.split('/');
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join('/'));
}));
const failure = (code, backup) => Object.assign(updateError(code), backup && { backup });

function requireValid(condition, code = 'UPDATE_ARCHIVE') {
  if (!condition) throw failure(code);
}

function identity(bytes, version, code = 'UPDATE_ARCHIVE') {
  const manifest = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  requireValid(manifest?.name === plugin && manifest.displayName === 'Agent Bridge', code);
  requireValid(manifest.version === version, 'UPDATE_VERSION');
}

// Early Node 22 builds did not expose zlib.crc32 yet.
function checksum(bytes) {
  if (zlib.crc32) return zlib.crc32(bytes);
  let crc = -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ -1) >>> 0;
}

// Accept the small, single-disk ZIP dialect emitted by package.ps1. Compare
// both headers, reject gaps/overlaps and special files, cap actual inflation
// and never derive a destination path from an archive member.
function unpack(zip, version) {
  const word = (i) => zip.readUInt16LE(i);
  const uint = (i) => zip.readUInt32LE(i);
  const end = zip.length - 22;
  requireValid(end > 0 && uint(end) === 0x06054b50 && !uint(end + 4) && !word(end + 20));
  requireValid(word(end + 8) === files.length && word(end + 10) === files.length);
  const directory = uint(end + 16);
  requireValid(directory + uint(end + 12) === end);
  let offset = directory;
  let local = 0;
  let total = 0;
  const result = new Map();
  for (let i = 0; i < files.length; i++) {
    requireValid(uint(offset) === 0x02014b50 && uint(offset + 42) === local && uint(local) === 0x04034b50);
    const flags = word(offset + 8);
    const method = word(offset + 10);
    const packed = uint(offset + 20);
    const size = uint(offset + 24);
    const length = word(offset + 28);
    const attributes = uint(offset + 38);
    const type = attributes >>> 28;
    requireValid((flags === 0 || flags === 0x800) && (method === 0 || method === 8));
    requireValid(!(attributes & 0x458) && (type === 0 || type === 8));
    requireValid(!uint(offset + 30) && !word(offset + 34) && !word(local + 28));
    requireValid(zip.subarray(offset + 6, offset + 30).equals(zip.subarray(local + 4, local + 28)));
    const bytes = zip.subarray(offset + 46, offset + 46 + length);
    const name = files.find((file) => bytes.equals(Buffer.from(plugin + '/' + file)));
    requireValid(name && !result.has(name) && bytes.equals(zip.subarray(local + 30, local + 30 + length)));
    total += size;
    const start = local + 30 + length;
    requireValid(size > 0 && size <= maxZip && total <= 2 * maxZip && packed > 0 && start + packed <= directory);
    const input = zip.subarray(start, start + packed);
    let output = input;
    if (method === 8) {
      const inflated = zlib.inflateRawSync(input, { maxOutputLength: size, info: true });
      requireValid(inflated.engine.bytesWritten === packed);
      output = inflated.buffer;
    }
    requireValid(output.length === size && checksum(output) === uint(offset + 16));
    result.set(name, output);
    offset += 46 + length;
    local = start + packed;
  }
  requireValid(offset === end && local === directory);
  identity(result.get('plugin.json'), version);
  return result;
}

function regular(file) {
  const stat = fs.lstatSync(file);
  return stat.isFile() && stat.nlink === 1;
}

function directory(root) {
  const stat = fs.lstatSync(root);
  return stat.isDirectory() && !stat.isSymbolicLink();
}

function separate(a, b) {
  const relative = path.relative(a, b);
  return path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep);
}

function locations(pluginRoot, dataRoot) {
  requireValid(path.isAbsolute(pluginRoot) && path.isAbsolute(dataRoot), 'UPDATE_LOCATION');
  const home = path.resolve(pluginRoot, '../../..');
  const expected = path.join(home, 'config', 'plugins', plugin);
  requireValid(path.basename(home) === '.gemini' && !path.relative(expected, pluginRoot), 'UPDATE_LOCATION');
  // The user may redirect .gemini itself to a different drive via a junction.
  const realHome = fs.realpathSync(home);
  const root = path.join(realHome, 'config', 'plugins', plugin);
  for (const item of [path.dirname(path.dirname(root)), path.dirname(root), root, dataRoot]) {
    requireValid(directory(item), 'UPDATE_LOCATION');
  }
  requireValid(!path.relative(root, fs.realpathSync(pluginRoot)), 'UPDATE_LOCATION');
  const data = fs.realpathSync(dataRoot);
  const backups = path.join(realHome, 'plugin_backups');
  for (const target of [root, backups]) {
    requireValid(separate(target, data) && separate(data, target), 'UPDATE_LOCATION');
  }
  return { root, data, backups };
}

function installed(root, currentVersion) {
  // A development checkout, partial install, link or user-added file must
  // never be overwritten by the updater.
  requireValid(directory(root), 'UPDATE_LOCATION');
  for (const name of folders) requireValid(directory(path.join(root, name)), 'UPDATE_LOCATION');
  for (const name of files) requireValid(regular(path.join(root, name)), 'UPDATE_LOCATION');
  let count = 0;
  for (const folder of ['', ...folders]) {
    count += fs.readdirSync(path.join(root, folder)).length;
  }
  requireValid(count === files.length + folders.size, 'UPDATE_LOCATION');
  identity(fs.readFileSync(path.join(root, 'plugin.json')), currentVersion, 'UPDATE_LOCATION');
}

async function copyData(source, target, top = true) {
  await fs.promises.mkdir(target);
  for (const name of await fs.promises.readdir(source)) {
    if (top && name === 'update.lock') continue;
    const from = path.join(source, name);
    const to = path.join(target, name);
    const input = await fs.promises.lstat(from);
    if (input.isDirectory() && !input.isSymbolicLink()) await copyData(from, to, false);
    else {
      requireValid(input.isFile() && input.nlink === 1, 'UPDATE_BACKUP');
      await fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL);
    }
  }
}

function makeTree(root, populate) {
  fs.mkdirSync(root);
  for (const name of folders) fs.mkdirSync(path.join(root, name));
  for (const name of files) populate(name, path.join(root, name));
}

function replaceFiles(root, staged, previous, backup, idle) {
  try {
    makeTree(previous, (name, target) => fs.copyFileSync(path.join(root, name), target, fs.constants.COPYFILE_EXCL));
  } catch { throw failure('UPDATE_BACKUP'); }
  idle();
  const applied = [];
  try {
    for (const name of files) {
      fs.renameSync(path.join(staged, name), path.join(root, name));
      applied.push(name);
    }
  } catch {
    let restored = true;
    for (const name of applied.reverse()) {
      try {
        const temp = path.join(staged, name);
        fs.copyFileSync(path.join(previous, name), temp, fs.constants.COPYFILE_EXCL);
        fs.renameSync(temp, path.join(root, name));
      } catch { restored = false; }
    }
    throw failure(restored ? 'UPDATE_INSTALL' : 'UPDATE_ROLLBACK', backup);
  }
}

function swap(root, staged, backup, idle) {
  const previous = path.join(backup, 'plugin');
  try {
    fs.renameSync(root, previous);
  } catch (error) {
    if (!['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
    // A host may keep its working directory open. No process-wide chdir.
    return replaceFiles(root, staged, previous, backup, idle);
  }
  try {
    fs.renameSync(staged, root);
  } catch {
    try { fs.renameSync(previous, root); }
    catch { throw failure('UPDATE_ROLLBACK', backup); }
    throw failure('UPDATE_INSTALL', backup);
  }
}

export async function installArchive({ archive, sha256, pluginRoot, dataRoot, version, currentVersion, busy }) {
  const idle = () => requireValid(typeof busy === 'function' && !busy(), 'UPDATE_BUSY');
  idle();
  requireValid(validVersion(version) && validVersion(currentVersion) &&
    compareVersions(version, currentVersion) > 0, 'UPDATE_VERSION');
  let stage = 'UPDATE_LOCATION';
  let backup;
  let staged;
  let owned;
  let swapping = false;
  try {
    const { root, data, backups } = locations(pluginRoot, dataRoot);
    installed(root, currentVersion);
    stage = 'UPDATE_ARCHIVE';
    requireValid(path.isAbsolute(archive) && regular(archive) && fs.statSync(archive).size <= maxZip);
    const zip = fs.readFileSync(archive);
    requireValid(createHash('sha256').update(zip).digest('hex') === sha256, 'UPDATE_HASH');
    const entries = unpack(zip, version);
    stage = 'UPDATE_BACKUP';
    if (!fs.existsSync(backups)) fs.mkdirSync(backups);
    requireValid(directory(backups), 'UPDATE_BACKUP');
    backup = path.join(backups, 'agent-bridge-' + currentVersion + '-' + randomUUID());
    fs.mkdirSync(backup);
    owned = fs.lstatSync(backup, { bigint: true });
    await copyData(data, path.join(backup, 'data'));
    stage = 'UPDATE_INSTALL';
    requireValid(directory(backups) && directory(backup), 'UPDATE_BACKUP');
    // No await between revalidation and commit. The caller holds the update lock.
    const verified = locations(pluginRoot, dataRoot);
    requireValid(verified.root === root && verified.data === data, 'UPDATE_LOCATION');
    installed(root, currentVersion);
    staged = path.join(backup, 'staged');
    makeTree(staged, (name, target) => {
      const content = entries.get(name);
      fs.writeFileSync(target, content, { flag: 'wx' });
      requireValid(regular(target) && fs.readFileSync(target).equals(content), 'UPDATE_INSTALL');
    });
    idle();
    swapping = true;
    swap(root, staged, backup, idle);
    return { backup };
  } catch (error) {
    if (error.code?.startsWith('UPDATE_')) throw error;
    throw failure(stage);
  } finally {
    if (owned) {
      try {
        const now = fs.lstatSync(backup, { bigint: true });
        // Keep any complete/partial copy of the prior plugin, particularly
        // when a rollback was blocked. Remove only our own scratch tree.
        const target = swapping ? staged : backup;
        if (target && now.ino === owned.ino && now.dev === owned.dev &&
            directory(target) && !path.relative(target, fs.realpathSync(target))) {
          fs.rmSync(target, { recursive: true, force: true });
        }
      } catch { /* A locked temporary file must not mask the commit outcome. */ }
    }
  }
}
