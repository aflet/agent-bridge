import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, copyFileSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { writeSharedJson } from './jobs.mjs';

const execute = promisify(execFile);
const packages = { opencode: '@opencode/cli@2.5.1', dsh: '@deepseek-ai/dsh@0.3.0-rc.2' };
const names = { opencode: 'OpenCode', dsh: 'DeepSeek Harness', shell: 'Windows PowerShell' };
const binaries = { opencode: ['opencode.cmd', 'opencode.exe'], dsh: ['dsh.exe', 'dsh.cmd'], shell: ['powershell.exe'] };
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const guide = (detail) => ({ kind: 'guide', detail });
const failed = (message) => ({ ok: false, message });
const join = (dir, ...rest) => dir && path.join(dir, ...rest);
const separator = path.delimiter;
const pathQuery = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Environment]::GetEnvironmentVariable('Path','User')"];

function local(dir) {
  return typeof dir === 'string' && path.isAbsolute(dir) && !/^(?:\\\\|\/\/)/.test(dir)
    && !/[";\u0000-\u001f]/.test(dir) && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(dir);
}

function directories(values) {
  const dirs = new Map();
  for (const raw of values) {
    const dir = raw?.trim().replace(/^"(.*)"$/, '$1');
    if (!local(dir) || /[\\/]node_modules[\\/]\.bin[\\/]?$/i.test(dir)) continue;
    const key = path.resolve(dir).toLowerCase();
    if (!dirs.has(key)) dirs.set(key, path.resolve(dir));
  }
  return [...dirs.values()];
}

function file(target) {
  try { return local(target) && statSync(target, { throwIfNoEntry: false })?.isFile(); }
  catch { return false; }
}

function privateFolder(root, folder) {
  const dir = lstatSync(folder, { bigint: true });
  if (!dir.isDirectory() || dir.isSymbolicLink() || lstatSync(root).isSymbolicLink() ||
    !uuid.test(path.basename(folder)) ||
    path.dirname(realpathSync(folder)).toLowerCase() !== realpathSync(root).toLowerCase()) throw new Error();
  return dir;
}

// A failed npm install can leave a partial tree. Never follow a junction or
// remove an unrelated replacement that appeared while npm was running.
function discard(root, { folder, identity }) {
  const current = privateFolder(root, folder);
  if (current.dev !== identity.dev || current.ino !== identity.ino) return;
  const pending = [folder];
  while (pending.length) {
    const parent = pending.pop();
    for (const item of readdirSync(parent, { withFileTypes: true })) {
      if (item.isSymbolicLink()) return;
      if (item.isDirectory()) pending.push(path.join(parent, item.name));
    }
  }
  rmSync(folder, { recursive: true, force: true });
}

function acceptsNode(version, engine) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return false;
  const [, major, minor, patch] = match.map(Number);
  if (engine === 'opencode') return major >= 22;
  // @deepseek-ai/dsh@0.3.0-rc.2 declares ^24.22.3 || >=26.13.1.
  return (major === 24 && (minor > 22 || (minor === 22 && patch >= 3))) ||
    major > 26 || (major === 26 && (minor > 13 || (minor === 13 && patch >= 1)));
}

function failure(error) {
  if (error.killed || error.code === 'ETIMEDOUT') return failed('修复超时，请检查网络连接或程序响应后重试。');
  const category = String(error.code) + ' ' + String(error.stderr ?? '');
  if (/EACCES|EPERM|EROFS/i.test(category)) return failed('没有足够权限，请检查插件数据目录及程序的读写权限。');
  if (/ENOSPC/i.test(category)) return failed('磁盘空间不足，请释放空间后重试。');
  if (/ETIMEDOUT|ECONN|ENOTFOUND|EAI_AGAIN|CERT_|EHOST|E[45]\d\d\b/i.test(category)) {
    return failed('无法下载官方 npm 包，请检查网络、代理或证书设置。');
  }
  if (/EBADENGINE|EBADPLATFORM/i.test(category)) return failed('当前 Node.js 版本或 Windows 架构不兼容，请按说明手动安装。');
  return failed('修复未完成，请检查程序版本、npm 和插件数据目录。原有安装和配置已保留。');
}

// A named pipe is released by Windows even if the owning plugin host exits.
async function exclusive(root, action) {
  const name = createHash('sha256').update(realpathSync(root).toLowerCase()).digest('hex');
  const lock = createServer((socket) => socket.destroy());
  const held = await new Promise((resolve, reject) => {
    lock.once('error', (error) => error.code === 'EADDRINUSE' ? resolve(false) : reject(error));
    lock.listen({ path: process.platform === 'win32' ? '\\\\.\\pipe\\executor-repair-' + name
      : path.join(root, 'repair.sock'), exclusive: true }, () => resolve(true));
  });
  if (!held) return failed('另一个窗口正在修复环境，请稍后复检。');
  try { return await action(); } finally { lock.close(); }
}

export function createRepairTools({ dataRoot, env = process.env, run = execute, runSync = execFileSync, nodePath = process.execPath,
  platform = process.platform, arch = process.arch }) {
  const root = path.join(dataRoot, 'repair');
  const actions = new WeakMap();
  const variable = Object.hasOwn(env, 'PATH') ? 'PATH' : Object.keys(env).find((name) => name.toUpperCase() === 'PATH') || 'PATH';
  const initial = env[variable] || '';
  const windows = env.SystemRoot || env.WINDIR || 'C:\\Windows';
  const system = path.join(windows, 'System32');
  const shell = path.join(system, 'WindowsPowerShell', 'v1.0');
  const ps = path.join(shell, 'powershell.exe');
  const nodeDirs = [path.dirname(nodePath), join(env.ProgramFiles, 'nodejs'), join(env.LOCALAPPDATA, 'Programs', 'nodejs')];
  const npmDirs = [join(env.APPDATA, 'npm'), env.NPM_CONFIG_PREFIX, env.npm_config_prefix];
  const userDirs = [];
  let userPathLoaded = false;
  const saved = (tool) => path.join(root, tool + '.json');

  function revision(tool) {
    try {
      const status = lstatSync(saved(tool), { bigint: true });
      return [status.ino, status.size, status.mtimeNs].join(':');
    } catch { return ''; }
  }

  function known(tool, includeUser = true) {
    if (tool === 'shell') return [shell];
    const app = tool === 'opencode' ? 'OpenCode' : 'DeepSeek Harness';
    return directories([
      join(env.USERPROFILE, tool === 'opencode' ? '.opencode' : '.dsh', 'bin'),
      join(env.USERPROFILE, '.local', 'bin'), join(env.LOCALAPPDATA, 'Programs', app),
      join(env.LOCALAPPDATA, 'Programs', app, 'bin'), join(env.ProgramFiles, app),
      ...npmDirs, ...nodeDirs, ...initial.split(separator), ...(includeUser ? userDirs : []),
    ]);
  }

  // A record may select a trusted directory or one generated installation.
  // Never accept an arbitrary executable, command line, or PATH from JSON.
  function resolved(tool, record) {
    const { dir, installation, binary } = record;
    if (!binaries[tool].includes(binary)) return;
    if (installation !== undefined) {
      if (typeof installation !== 'string' || !uuid.test(installation) || tool === 'shell' || dir !== undefined ||
        binary !== (tool === 'dsh' ? 'dsh.cmd' : 'opencode.exe')) return;
      const folder = path.join(root, installation, 'bin');
      const target = path.join(folder, binary);
      if (file(target) && realpathSync(target).toLowerCase() === path.join(realpathSync(root), installation, 'bin', binary).toLowerCase()) {
        return folder;
      }
    } else if (local(dir)) {
      // Most records need no subprocess. A directory only on the current
      // Windows user's PATH must be revalidated on a fresh plugin host.
      if (record.userPath === true && tool !== 'shell' && !userPathLoaded && !known(tool, false).includes(dir)) {
        if (!file(ps)) return;
        const result = runSync(ps, pathQuery, { env: { ...env }, cwd: dataRoot, windowsHide: true,
          encoding: 'utf8', timeout: 4_000, maxBuffer: 256 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
        updateUserPath(result);
      }
      if (known(tool).includes(dir) && file(path.join(dir, binary))) return dir;
    }
  }

  function restore() {
    if (platform !== 'win32') return;
    const installed = [];
    const recovered = [];
    for (const tool of ['shell', 'opencode', 'dsh']) {
      try {
        if (lstatSync(root).isSymbolicLink()) break;
        const record = saved(tool);
        const stat = lstatSync(record);
        if (!stat.isFile() || stat.size > 8192) continue;
        const value = JSON.parse(readFileSync(record, 'utf8'));
        const dir = resolved(tool, value);
        if (dir) (value.installation ? installed : recovered).push(dir);
      } catch { /* Missing, stale and malformed records are ignored independently. */ }
    }
    // A recovered global npm directory may also contain a broken copy of
    // the other engine. Put the dedicated, single-command directories first.
    const dirs = [...new Set([...installed, ...recovered])];
    const paths = dirs.length ? [...dirs, ...initial.split(separator).filter((entry) =>
      entry && !dirs.some((dir) => dir.toLowerCase() === entry.toLowerCase()))].join(separator) : initial;
    if (paths !== (env[variable] || '')) env[variable] = paths;
    return paths;
  }

  function invoke(executable, args, options = {}) {
    return run(executable, args, { env: { ...env }, cwd: dataRoot, windowsHide: true, encoding: 'utf8',
      timeout: 6_000, maxBuffer: 256 * 1024, ...options });
  }

  async function inspect(tool, target) {
    const args = tool === 'shell' ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      '$PSVersionTable.PSVersion.ToString()'] : ['--version'];
    const check = (flags) => target.endsWith('.cmd')
      ? invoke(path.join(system, 'cmd.exe'), ['/d', '/v:off', '/s', '/c', '""%EXECUTOR_REPAIR_CLI%" ' + flags.join(' ') + '"'],
        { windowsVerbatimArguments: true, env: { ...env, EXECUTOR_REPAIR_CLI: target } })
      : invoke(target, flags);
    const { stdout } = await check(args);
    const version = stdout.match(/\bv?(\d+\.\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?)/)?.[1];
    if (!version) return;
    if (tool === 'opencode' && !/(?:^|\s)acp\b|Agent Client Protocol/i.test((await check(['acp', '--help'])).stdout)) return;
    return version;
  }

  function updateUserPath(stdout) {
    userDirs.splice(0, userDirs.length, ...directories(stdout.trim().split(separator)));
    userPathLoaded = true;
  }

  async function readPath() {
    if (!file(ps)) return;
    try {
      updateUserPath((await invoke(ps, pathQuery)).stdout);
    } catch { /* The standard installation directories still work without the registry. */ }
  }

  function propose(action, label, detail) {
    const plan = Object.freeze({ kind: action.install ? 'install' : 'path', label, detail });
    actions.set(plan, { ...action, revision: revision(action.tool) });
    return plan;
  }

  async function plan(engine, id) {
    if (platform !== 'win32' || !['opencode', 'dsh'].includes(engine) || !['cli', 'shell'].includes(id)) {
      return guide('此项需要手动处理。');
    }
    const tool = id === 'shell' ? 'shell' : engine;
    if (tool !== 'shell') await readPath();
    let attempts = 0;
    for (const dir of known(tool)) {
      const binary = binaries[tool].find((name) => file(path.join(dir, name)));
      if (!binary) continue;
      if (++attempts > 4) break;
      try {
        const version = await inspect(tool, path.join(dir, binary));
        if (version) return propose({ tool, dir, binary }, '恢复 ' + names[tool] + ' 路径',
          '找到 ' + names[tool] + ' ' + version + '（' + path.join(dir, binary) +
          '）。仅为本插件和子进程恢复路径，不修改系统 PATH。');
      } catch { /* A broken executable must not hide a working copy elsewhere. */ }
    }
    if (tool === 'shell') return guide('系统目录中的 powershell.exe 不可用，请修复 Windows PowerShell 5.1 后复检。');
    if (!['x64', 'arm64'].includes(arch)) return guide('当前 Windows 架构不支持自动安装。');
    const dirs = directories([...nodeDirs, ...npmDirs, ...initial.split(separator), ...userDirs]);
    const npm = dirs.map((dir) => path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')).find(file);
    if (!npm) return guide('未找到 npm，请安装含 npm 的 Node.js 后复检。');
    let probes = 0;
    for (const dir of dirs) {
      const node = path.join(dir, 'node.exe');
      if (!file(node)) continue;
      if (++probes > 4) break;
      try {
        const version = (await invoke(node, ['--version'])).stdout;
        if (acceptsNode(version, engine)) return propose({ tool, install: true, npm, node },
          '安装 ' + names[tool] + ' CLI', '通过 npm 从官方仓库下载 ' + packages[tool] +
          ' 及依赖，安装到插件数据目录 ' + root + '。首次下载可能需要数分钟。仅供本插件使用，保留现有安装和配置，不修改系统 PATH。');
      } catch { /* Look for another compatible Node installation. */ }
    }
    return guide(tool === 'dsh' ? '需要 Node.js 24.22.3 以上的 24.x，或 26.13.1 及以上版本，请升级后复检。'
      : '需要 Node.js 22 或更高版本，请安装后复检。');
  }

  async function install({ tool, npm, node }, folder, onStage) {
    if (!file(node) || !file(npm) || !acceptsNode((await invoke(node, ['--version'])).stdout, tool)) {
      throw Object.assign(new Error(), { code: 'EBADENGINE' });
    }
    onStage?.('installing');
    await invoke(node, [npm, 'install', '--global=false', '--prefix', folder, '--ignore-scripts', '--no-bin-links',
      '--no-package-lock', '--no-save', '--no-audit', '--no-fund', '--workspaces=false', '--include=optional',
      '--registry=https://registry.npmjs.org/', '--fetch-retries=1', packages[tool]],
    { cwd: folder, timeout: 8 * 60_000 });
    onStage?.('verifying');
    const modules = path.join(folder, 'node_modules');
    const bin = path.join(folder, 'bin');
    mkdirSync(bin);
    // Keep dependency executables out of PATH. Do not run package lifecycle scripts.
    if (tool === 'dsh') {
      if (!file(path.join(modules, '@deepseek-ai', 'dsh', 'lib', 'bin.js'))) throw new Error();
      const shim = '@echo off\r\nsetlocal DisableDelayedExpansion\r\nchcp 65001 >nul\r\n"' +
        node.replaceAll('%', '%%') + '" "%~dp0..\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*\r\n';
      writeFileSync(path.join(bin, 'dsh.cmd'), shim, { flag: 'wx' });
      return 'dsh.cmd';
    }
    // The official postinstall normally links the matching optional native package.
    const manifest = JSON.parse(readFileSync(path.join(modules, '@opencode', 'cli', 'package.json'), 'utf8'));
    const source = manifest.opencodeSourceBinary ?? 'opencode';
    if (!/^[a-z0-9-]+$/i.test(source)) throw new Error();
    const variants = arch === 'x64' ? ['x64', 'x64-baseline'] : ['arm64'];
    for (const variant of variants) {
      const exe = path.join(modules, '@opencode', 'cli-windows-' + variant, 'bin', source + '.exe');
      if (!file(exe)) continue;
      try {
        if (await inspect(tool, exe) !== '2.5.1') continue;
      } catch { continue; }
      const destination = path.join(bin, 'opencode.exe');
      try { linkSync(exe, destination); }
      catch { copyFileSync(exe, destination, constants.COPYFILE_EXCL); }
      return 'opencode.exe';
    }
    throw Object.assign(new Error(), { code: 'EBADPLATFORM' });
  }

  async function apply(plan, onStage) {
    const action = actions.get(plan);
    if (!action) return failed('修复方案无效，请重新自检。');
    actions.delete(plan);
    const { tool } = action;
    try {
      mkdirSync(root, { recursive: true });
      if (lstatSync(root).isSymbolicLink()) return failed('插件修复目录不能是链接，请检查后重试。');
      return await exclusive(root, async () => {
        if (revision(tool) !== action.revision) {
          restore();
          return failed('另一个窗口已更新该项，请复检后再决定是否修复。');
        }
        let record = { dir: action.dir, binary: action.binary };
        if (!action.install && !known(tool, false).includes(action.dir)) record.userPath = true;
        let pending;
        try {
          if (action.install) {
            const installation = randomUUID();
            const folder = path.join(root, installation);
            mkdirSync(folder);
            pending = { folder, identity: privateFolder(root, folder) };
            record = { installation, binary: await install(action, folder, onStage) };
          } else onStage?.('verifying');
          const dir = resolved(tool, record);
          const version = dir && await inspect(tool, path.join(dir, record.binary));
          if (!version || (action.install && !packages[tool].endsWith('@' + version))) {
            return failed('程序版本或命令不兼容，未启用新路径。请重新自检。');
          }
          if (!action.install) onStage?.('restoring');
          await writeSharedJson(saved(tool), record);
          pending = undefined;
          restore();
          return { ok: true, message: names[tool] + ' ' + version + (action.install ? ' 已安装至插件目录。' : ' 路径已恢复。') };
        } finally {
          // Only this attempt's newly created UUID directory can be discarded.
          if (pending) discard(root, pending);
        }
      });
    } catch (error) { return failure(error); }
  }

  return { restore, plan, apply };
}
