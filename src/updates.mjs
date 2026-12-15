import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { processIsRunning, readJson, writeJson } from './jobs.mjs';
import { liveTasks } from './queue.mjs';
import { compareVersions, downloadRelease, findRelease, parseRelease, updateError, validVersion } from './update-release.mjs';
import { installArchive } from './update-install.mjs';

const errors = {
  UPDATE_NETWORK: ['无法连接 GitHub，请检查网络后重试。', 'Cannot reach GitHub. Check the connection and try again.'],
  UPDATE_MISSING: ['GitHub 上暂时没有可用的更新文件。', 'No update files are available on GitHub yet.'],
  UPDATE_SOURCE: ['下载来源不符合预期，已取消更新。', 'Unexpected download source. Update cancelled.'],
  UPDATE_SIZE: ['更新文件超过大小限制。', 'Update file exceeds the size limit.'],
  UPDATE_MANIFEST: ['无法识别发布信息，请稍后重试。', 'Invalid release details. Try again later.'],
  UPDATE_HASH: ['安装包 SHA-256 校验失败，已取消更新。', 'Package SHA-256 check failed. Update cancelled.'],
  UPDATE_ARCHIVE: ['安装包内容不完整或不兼容，已取消更新。', 'Incomplete or incompatible package. Update cancelled.'],
  UPDATE_VERSION: ['版本或发布内容已变化，请重新检查更新。', 'The version or release has changed. Check again.'],
  UPDATE_LOCATION: ['仅支持从标准安装目录更新完整插件。请从 GitHub 下载完整安装包。', 'Updates require a complete plugin in the standard location. Download the full package from GitHub.'],
  UPDATE_BUSY: ['仍有任务在执行或排队，请等任务结束后重试。', 'Tasks are still running or queued. Try again when they finish.'],
  UPDATE_LOCKED: ['其他窗口正在安装更新，请稍后重试。', 'Another update is in progress. Try again shortly.'],
  UPDATE_BACKUP: ['备份失败，未安装更新。请检查磁盘空间和目录权限。', 'Backup failed. Nothing installed. Check disk space and folder permissions.'],
  UPDATE_INSTALL: ['安装失败，已保留原版本。请检查磁盘空间和文件占用。', 'Installation failed. The original version was retained. Check disk space and open files.'],
  UPDATE_ROLLBACK: ['未能完整恢复旧版，请从下方备份恢复插件。', 'Rollback was incomplete. Restore the plugin from the backup below.'],
  UPDATE_SETTINGS: ['无法读写更新设置，请检查插件数据目录。', 'Cannot access update preferences. Check the plugin data folder.'],
};

// Publish a complete PID atomically. An interrupted host must not block later tasks.
export function updateLocked(dataRoot) {
  const file = path.join(dataRoot, 'update.lock');
  if (!fs.existsSync(file)) return false;
  try { return processIsRunning(readJson(file).pid); }
  catch { return fs.existsSync(file); }
}

function acquire(dataRoot) {
  const file = path.join(dataRoot, 'update.lock');
  const id = randomUUID();
  const temp = file + '.' + id;
  fs.writeFileSync(temp, JSON.stringify({ pid: process.pid, id }), { flag: 'wx' });
  try {
    if (fs.existsSync(file) && !updateLocked(dataRoot)) fs.unlinkSync(file);
    fs.linkSync(temp, file);
  } catch { throw updateError('UPDATE_LOCKED'); }
  finally { fs.rmSync(temp, { force: true }); }
  return () => {
    if (readJson(file).id === id) fs.unlinkSync(file);
  };
}

export function tasksBusy(dataRoot) {
  if (liveTasks(dataRoot).length) return true;
  const jobs = path.join(dataRoot, 'jobs');
  if (!fs.existsSync(jobs)) return false;
  // Cover the gap between reserving a job and the worker joining the live queue.
  return fs.readdirSync(jobs, { withFileTypes: true }).some(entry => {
    if (!entry.isDirectory() || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(entry.name)) return false;
    const dir = path.join(jobs, entry.name);
    if (fs.existsSync(path.join(dir, 'result.json'))) return false;
    const decision = path.join(dir, 'decision');
    if (fs.existsSync(decision)) return fs.readFileSync(decision, 'utf8') !== 'skip';
    return Date.now() - fs.statSync(dir).mtimeMs < 30000;
  });
}

export function updateController({ pluginRoot, dataRoot, current, language = () => 'zh-CN',
  now = Date.now, request = fetch, install = installArchive, busy = () => tasksBusy(dataRoot) }) {
  const file = path.join(dataRoot, 'updates.json');
  const manifest = path.join(pluginRoot, 'plugin.json');
  const receipt = path.join(dataRoot, 'update-receipt.json');
  const pending = new Map();
  let installing = false;
  let installed, backup;
  const describe = code => (errors[code] ?? errors.UPDATE_NETWORK)[language() === 'en' ? 1 : 0];

  function load() {
    const data = fs.existsSync(file) ? readJson(file) : {};
    const channel = data.channel === 'beta' ? 'beta' : 'stable';
    const state = { channel, automatic: data.automatic !== false };
    if (Number.isFinite(data.checkedAt)) state.checkedAt = data.checkedAt;
    if (data.failure && Object.hasOwn(errors, data.failure)) state.failure = data.failure;
    if (data.release) {
      try { state.release = parseRelease(data.release, channel); }
      catch { delete state.checkedAt; }
    }
    return state;
  }
  function save(state) {
    fs.mkdirSync(dataRoot, { recursive: true });
    writeJson(file, state);
    return state;
  }
  function view(state, error, location) {
    const { automatic, channel, checkedAt, release } = state;
    const out = { current, automatic, channel, checkedAt };
    if (installed) return { ...out, installed, backup };
    if (error || state.failure) return { ...out, error: describe(error || state.failure), backup: location };
    if (release && compareVersions(release.version, current) > 0) {
      out.available = { version: release.version, notes: release.notes };
    }
    return out;
  }
  // The old process can confirm a file replacement, but only a matching
  // server and on-disk manifest can confirm activation after a reload.
  function confirmActivation(result) {
    if (result.installed || !fs.existsSync(receipt)) return result;
    try {
      const { from, to } = readJson(receipt);
      if (to === current && validVersion(from) && compareVersions(current, from) > 0 &&
          readJson(manifest).version === current) {
        fs.unlinkSync(receipt);
        result.upgradedFrom = from;
      }
    } catch { /* Optional notice. Never interfere with checking releases. */ }
    return result;
  }
  async function check(channel) {
    let release, failure;
    try { release = await findRelease(channel, request); }
    catch (error) { failure = Object.hasOwn(errors, error.code) ? error.code : 'UPDATE_NETWORK'; }
    const state = load();
    if (state.channel !== channel || installed || updateLocked(dataRoot)) return state;
    return save({ ...state, checkedAt: now(), release, failure });
  }

  async function apply(state, version) {
    const release = state.release;
    if (installing || updateLocked(dataRoot)) throw updateError('UPDATE_LOCKED');
    if (state.failure || !release || release.version !== version || compareVersions(version, current) <= 0) {
      throw updateError('UPDATE_VERSION');
    }
    if (busy()) throw updateError('UPDATE_BUSY');
    installing = true;
    let temp, unlock;
    try {
      // Revalidate the exact offer before downloading. Never silently install a
      // different release, including a replacement published under the same tag.
      const fresh = await findRelease(state.channel, request);
      if (fresh.version !== version || fresh.sha256 !== release.sha256) throw updateError('UPDATE_VERSION');
      const bytes = await downloadRelease(fresh, request);
      temp = fs.mkdtempSync(path.join(tmpdir(), 'agent-bridge-update-'));
      const archive = path.join(temp, 'plugin.zip');
      fs.writeFileSync(archive, bytes, { flag: 'wx' });
      unlock = acquire(dataRoot);
      const latest = load();
      if (latest.channel !== state.channel || latest.release?.version !== version ||
          latest.release?.sha256 !== fresh.sha256) throw updateError('UPDATE_VERSION');
      if (busy()) throw updateError('UPDATE_BUSY');
      const result = await install({ archive, sha256: fresh.sha256, pluginRoot, dataRoot, currentVersion: current, version, busy });
      installed = version;
      backup = result.backup;
      try { writeJson(receipt, { from: current, to: version }); }
      catch { /* The new files are already installed. */ }
    } finally {
      installing = false;
      try { unlock?.(); } finally {
        if (temp) {
          try { fs.rmSync(temp, { force: true, recursive: true, maxRetries: 2 }); }
          catch { /* A locked download must not hide a successful install. */ }
        }
      }
    }
  }

  async function execute({ action, channel, automatic, version }) {
    let state = { automatic: true, channel: 'stable' };
    try {
      state = load();
      if (!installed && fs.existsSync(manifest)) {
        const disk = readJson(manifest).version;
        if (validVersion(disk) && compareVersions(disk, current) > 0) installed = disk;
      }
      if (installed || action === 'status') return view(state);
      if (updateLocked(dataRoot)) return view(state, 'UPDATE_LOCKED');
      if (action === 'configure') {
        if (typeof automatic === 'boolean') state.automatic = automatic;
        if (channel && channel !== state.channel) state = { channel, automatic: state.automatic };
        return view(save(state));
      }
      if (action === 'install') {
        try { await apply(state, version); }
        catch (error) {
          return view(state, Object.hasOwn(errors, error.code) ? error.code :
            ['ENOSPC', 'EACCES', 'EPERM'].includes(error.code) ? 'UPDATE_INSTALL' : 'UPDATE_NETWORK', error.backup);
        }
        return view(state);
      }
      if (action === 'auto' && (!state.automatic || (state.checkedAt <= now() &&
          new Date(state.checkedAt).toDateString() === new Date(now()).toDateString()))) return view(state);
      if (!pending.has(state.channel)) {
        const key = state.channel;
        pending.set(key, check(key).finally(() => pending.delete(key)));
      }
      return view(await pending.get(state.channel));
    } catch { return view(state, 'UPDATE_SETTINGS'); }
  }
  return async args => {
    const result = await execute(args);
    return args.action === 'auto' ? confirmActivation(result) : result;
  };
}
