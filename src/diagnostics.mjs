import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

async function powershell(args, timeout = 12_000) {
  const { stdout } = await exec('powershell.exe', ['-NoLogo', '-NoProfile', ...args], {
    cwd: homedir(), windowsHide: true, timeout, maxBuffer: 1024 * 1024, encoding: 'utf8',
  });
  return stdout.trim();
}

export async function listModels(launcher, modelSchema, workspace) {
  const stdout = await powershell(['-File', launcher, '-ListModels', '-WithVariants', '-WithNames',
    ...(workspace ? ['-Workspace', workspace] : [])], 20_000);
  const entries = stdout.split(/\r?\n/).map((line) => line.trim());
  return [...new Set(entries.filter((line) => line && modelSchema.safeParse(line.split('\t', 1)[0]).success))];
}

export function modelChoices(entries) {
  const models = new Set();
  const variants = {};
  const names = {};
  for (const entry of entries) {
    const [selection, name] = entry.split('\t');
    const [id, variant] = selection.split('#');
    if (name) {
      // Only attach display metadata to IDs in the CLI's preceding model list.
      if (models.has(id) && !variant) names[id] = name;
      continue;
    }
    models.add(id);
    if (variant) (variants[id] ??= []).push(variant);
  }
  return { models: [...models].sort(), variants, names };
}

// CLI startup is expensive. Share concurrent reads across panels, but never
// reuse a project's model list for another workspace or for a diagnostic.
export function modelCatalog(load, now = Date.now) {
  const cache = new Map();
  const pending = new Map();
  return function get(workspace, refresh = false) {
    const key = workspace || '';
    if (pending.has(key)) return pending.get(key);
    const entry = cache.get(key);
    if (!refresh && entry && entry.until > now()) return Promise.resolve(entry.models);
    cache.delete(key);
    const request = Promise.resolve().then(() => load(workspace)).then((models) => {
      if (models.length) {
        if (cache.size >= 16) cache.delete(cache.keys().next().value);
        cache.set(key, { models, until: now() + 60_000 });
      }
      return models;
    }).finally(() => pending.delete(key));
    pending.set(key, request);
    return request;
  };
}

async function probeDirectory(root) {
  const probe = path.join(root, '.check-' + randomUUID());
  await writeFile(probe, 'ok', { flag: 'wx' });
  try {
    if (await readFile(probe, 'utf8') !== 'ok') throw new Error('Read back failed');
  } finally {
    await unlink(probe);
  }
}

async function checkFolder(add, id, title, directory, allowMissing = false) {
  let target = directory;
  try {
    for (;;) {
      try {
        if (!(await stat(target)).isDirectory()) throw new Error('Not a folder');
        break;
      } catch (error) {
        if (!allowMissing || error.code !== 'ENOENT' || path.dirname(target) === target) throw error;
        target = path.dirname(target);
      }
    }
    await probeDirectory(target);
    add(id, title, 'ok', target === directory ? directory + ' 读写正常。'
      : directory + ' 尚未创建。上级目录 ' + target + ' 可写。');
  } catch {
    add(id, title, 'error', '请检查路径及读写权限 ' + directory);
  }
}

function versionLine(stdout) {
  return stdout.match(/(?:^|\s)v?(\d+\.\d+(?:\.\d+){0,2})(?=$|[\s+-])/i)?.[1];
}

export async function selfCheck({ launcher, worker, dataRoot, modelSchema, selectedModel, project, pluginVersion }) {
  const checks = [];
  const add = (id, title, status, message) => checks.push({ id, title, status, message });
  const supported = process.platform === 'win32' && Number(process.versions.node.split('.')[0]) >= 22;
  add('runtime', '运行环境', supported ? 'ok' : 'error', supported
    ? 'Windows · Node.js ' + process.version : '请使用 Windows 和 Node.js 22 或更高版本。');
  try {
    for (const file of [launcher, worker]) {
      if (!(await stat(file)).isFile()) throw new Error('Not a file');
    }
    const root = path.resolve(path.dirname(worker), '..');
    const manifest = JSON.parse(await readFile(path.join(root, 'plugin.json'), 'utf8'));
    const match = manifest.version === pluginVersion;
    add('files', '插件文件', match ? 'ok' : 'warning', '运行版本 v' + pluginVersion + ' · ' + root +
      (match ? '' : '。清单版本为 ' + manifest.version + '，请完整更新并重启客户端。'));
  } catch {
    add('files', '插件文件', 'error', '请从安装包完整更新 bundle 和 skills 目录。');
  }
  try {
    await mkdir(dataRoot, { recursive: true });
    await probeDirectory(dataRoot);
    add('data', '插件数据目录', 'ok', '临时文件读写和清理正常。');
  } catch {
    add('data', '插件数据目录', 'error', '请检查插件数据目录的可用空间及读写权限。');
  }
  if (project) {
    await checkFolder(add, 'workspace', '项目工作目录', project.workspace);
    await checkFolder(add, 'output', '项目产物目录', project.outputDirectory, true);
  }
  let shellReady = false;
  try {
    const version = versionLine(await powershell(['-Command', '$PSVersionTable.PSVersion.ToString()']));
    if (!version) throw new Error('No version');
    shellReady = true;
    add('shell', 'Windows PowerShell', 'ok', '版本 ' + version);
  } catch {
    add('shell', 'Windows PowerShell', 'error', '无法运行 powershell.exe，请检查系统安装和 PATH。');
  }
  let cliReady = false;
  if (shellReady) {
    try {
      const version = versionLine(await powershell(['-File', launcher, '-CliVersion',
        ...(project ? ['-Workspace', project.workspace] : [])]));
      if (!version) throw new Error('No version');
      cliReady = true;
      add('cli', 'OpenCode CLI', 'ok', '版本 ' + version);
    } catch {
      add('cli', 'OpenCode CLI', 'error', '无法读取版本。请检查 PATH 中的 opencode.cmd 或 opencode.exe，以及启动脚本是否可运行。');
    }
  } else add('cli', 'OpenCode CLI', 'warning', '请先恢复 PowerShell 后再检查。');

  if (cliReady) {
    try {
      const { models, variants, names } = modelChoices(await listModels(launcher, modelSchema, project?.workspace));
      const current = project ? project.model : selectedModel();
      const [model, variant] = current.split('#');
      const display = names[model] ? names[model] + ' · ' + current : current;
      if (!models.length) add('models', '执行模型', 'warning', '未列出模型，请检查 OpenCode 供应商配置。');
      else if (model && !models.includes(model)) {
        add('models', '执行模型', 'warning', '当前模型 ' + model + ' 未在列表中，请刷新后重新选择。');
      } else if (variant && !variants[model]?.includes(variant)) {
        add('models', '执行模型', 'warning', display + ' 未列出已选执行等级 ' + variant + '，请刷新后核对。');
      } else {
        add('models', '执行模型', 'ok', '已列出 ' + models.length + ' 个模型。' + (current ? '包含当前选择 ' + display : '跟随 OpenCode 默认设置。'));
      }
    } catch {
      add('models', '执行模型', 'error', '无法读取模型，请在终端检查 opencode models 和本机模型设置。');
    }
  } else add('models', '执行模型', 'warning', 'CLI 暂不可用，已跳过模型检查。');

  return { checks, checkedAt: Date.now(), pluginVersion, project };
}
