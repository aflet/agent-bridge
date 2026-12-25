import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { probeDsh, probeDshCredential } from './dsh.mjs';
import { findCli } from './cli.mjs';
import { probeClaude } from './claude.mjs';
import { describeHarness } from './engines.mjs';
import { helpLinks } from './help-links.mjs';

const exec = promisify(execFile);

async function powershell(args, timeout = 12_000) {
  const { stdout } = await exec('powershell.exe', ['-NoLogo', '-NoProfile', ...args], {
    cwd: homedir(), windowsHide: true, timeout, maxBuffer: 1024 * 1024, encoding: 'utf8',
  });
  return stdout.trim();
}

export async function listModels(launcher, modelSchema, workspace, timeout = 20_000) {
  const stdout = await powershell(['-File', launcher, '-ListModels', '-WithVariants', '-WithNames',
    ...(workspace ? ['-Workspace', workspace] : [])], timeout);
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
  return function get(workspace, refresh = false, model) {
    const key = JSON.stringify([workspace || '', model || '']);
    if (pending.has(key)) return pending.get(key);
    const entry = cache.get(key);
    if (!refresh && entry && entry.until > now()) return Promise.resolve(entry.catalog);
    cache.delete(key);
    const request = Promise.resolve().then(() => load(workspace, model)).then((catalog) => {
      // Support both the legacy entry arrays and structured model catalogs.
      if ((catalog.models ?? catalog).length) {
        if (cache.size >= 16) cache.delete(cache.keys().next().value);
        cache.set(key, { catalog, until: now() + 60_000 });
      }
      return catalog;
    }).finally(() => pending.delete(key));
    pending.set(key, request);
    return request;
  };
}

async function probeDirectory(root) {
  const probe = path.join(root, '.check-' + randomUUID());
  const handle = await open(probe, 'wx');
  try {
    try {
      await handle.writeFile('ok');
    } finally {
      await handle.close();
    }
    if (await readFile(probe, 'utf8') !== 'ok') throw new Error('Read back failed');
  } finally {
    await unlink(probe);
  }
}

function folderFailure(add, id, title, directory, error) {
  const target = id === 'data' ? {} : { navigate: id };
  const fail = (message, guide) => add(id, title, 'error', message + ' · ' + directory, { guide, ...target });
  if (['ENOSPC', 'EDQUOT'].includes(error.code)) {
    fail('可用空间或磁盘配额不足', '检查所在磁盘的剩余空间和账户配额，释放空间或申请增加配额后复检。');
  } else if (['EEXIST', 'ENOTDIR'].includes(error.code)) {
    fail('路径被文件占用', id === 'data'
      ? '退出宿主，备份同名文件并改名，确认数据路径可用后重新启动。'
      : '请改用文件夹路径，确保每一级目录都没有同名文件。');
  } else if (error.code === 'ENOENT') {
    fail('找不到目录', '确认磁盘或网络共享已连接，检查路径是否正确，选择已有的工作目录后复检。');
  } else {
    fail('无法完成目录读写和清理', '确认磁盘可写，当前账户有权在此目录创建、读取和删除临时文件。' +
      (id === 'data' ? '如目录受管，请联系管理员。' : '也可以改用自己有写权限的目录。'));
  }
}

async function checkFolder(add, id, title, directory, allowMissing = false) {
  let target = directory;
  try {
    for (;;) {
      try {
        if (!(await stat(target)).isDirectory()) throw Object.assign(new Error('Not a folder'), { code: 'ENOTDIR' });
        break;
      } catch (error) {
        if (!allowMissing || error.code !== 'ENOENT' || path.dirname(target) === target) throw error;
        target = path.dirname(target);
      }
    }
    await probeDirectory(target);
    add(id, title, 'ok', target === directory ? directory + ' 读写正常。'
      : directory + ' 尚未创建。上级目录 ' + target + ' 可写。');
  } catch (error) {
    folderFailure(add, id, title, directory, error);
  }
}

const harnessNode = 'Harness 0.3.0-rc.2 需要 Node.js 24.22.3 至 24.x，或 26.13.1 及以上。';
const reload = '修改后完全退出并重新打开宿主，再运行自检。';
const reinstall = {
  guide: '待任务结束后，从同一版本的完整安装包重新安装插件，保留插件数据目录。' + reload,
  link: helpLinks.plugins,
};

function timedOut(error) {
  return error.killed || error.code === 'ETIMEDOUT';
}

async function checkFiles(add, launcher, worker, pluginVersion) {
  const root = path.resolve(path.dirname(worker), '..');
  const required = [launcher, worker];
  // A source checkout and an extracted plugin use different entry points.
  if (path.basename(path.dirname(worker)) === 'bundle') {
    for (const file of ['mcp_config.json', 'hooks.json', 'bundle/server.mjs', 'bundle/card.html',
      'bundle/file-delivery-hook.mjs', 'rules/opencode-delegation.md', 'scripts/default-routing.mjs',
      'skills/opencode-execute/SKILL.md', 'skills/bridge-session/SKILL.md', 'skills/opencode-execute/guard/index.js',
      'skills/opencode-execute/guard/test-writes.mjs', 'skills/opencode-execute/guard/dsh.mjs']) {
      required.push(path.join(root, file));
    }
  }
  let current;
  try {
    for (current of required) {
      const info = await stat(current);
      if (!info.isFile() || !info.size) throw new Error('Invalid plugin file');
    }
    current = path.join(root, 'plugin.json');
    const manifest = JSON.parse(await readFile(current, 'utf8'));
    if (typeof manifest?.version !== 'string' || !manifest.version) throw new Error('Missing version');
    const match = manifest.version === pluginVersion;
    add('files', '插件文件', match ? 'ok' : 'warning', '运行版本 v' + pluginVersion + ' · ' + root +
      (match ? '' : '。清单版本为 ' + manifest.version + '，请完整更新并重启客户端。'), match ? {} : reinstall);
  } catch {
    add('files', '插件文件', 'error', '插件文件缺失、损坏或不可读 · ' + path.relative(root, current), reinstall);
  }
}

function versionLine(stdout) {
  return stdout.match(/(?:^|\s)v?(\d+\.\d+(?:\.\d+){0,2})(?=$|[\s+-])/i)?.[1];
}

async function checkHarnessModel(add, project, dshModel) {
  let credential;
  try {
    credential = await probeDshCredential({ workspace: project?.workspace, dshModel });
  } catch {
    credential = dshModel
      ? { status: 'error', invalidModel: true, message: '无法核对所选 Harness 模型，请检查 ACP 配置后重试。' }
      : { status: 'warning', message: '读取 ACP 配置失败，无法确认凭据。' };
  }
  if (credential.invalidModel) {
    add('models', '执行模型', 'error', credential.message, {
      guide: '请核对当前工作目录的 Harness ACP 配置，刷新模型列表并重新选择可用模型。',
      link: helpLinks.harness, navigate: 'models',
    });
    return;
  }
  if (credential.status === 'info') {
    add('credential', 'Harness 模型凭据', 'info', credential.message, {
      guide: '自检只识别凭据管理服务，不读取托管密钥，也不连接模型。凭据是否有效以实际任务的认证结果为准。',
    });
    return;
  }
  const advice = credential.thirdParty
    ? '请在本机配置当前供应商的 apiKeyEnv 所引用的凭据。使用 Magpie 时可以重新接入并同步配置。重启宿主后复检。'
    : '请在本机为 DeepSeek 官方接口设置 DEEPSEEK_API_KEY，重启宿主后复检。';
  const guide = credential.status === 'error'
    ? advice +
      (project ? '' : '如仅在项目中配置，请填写项目工作目录后复检。') + '不要在对话中粘贴密钥。'
    : '请在 Harness 中核对当前供应商、认证方式和 ACP 配置。此提示不会阻止执行。';
  add('credential', 'Harness 模型凭据', credential.status, credential.message,
    { ...(credential.thirdParty && { thirdParty: true }), ...(credential.status !== 'ok' && { guide, link: helpLinks.harness }) });
}

export async function selfCheck({ launcher, worker, dataRoot, modelSchema, selectedModel, project, engine, harness = {}, pluginVersion }) {
  const checks = [];
  const rechecked = new Set();
  const add = (id, title, status, message, extra) => checks.push({
    id, title, status, message, ...(rechecked.has(id) && { rechecked: true }), ...extra,
  });
  if (process.platform !== 'win32') {
    add('runtime', '运行环境', 'error', '此插件需要 Windows。', {
      guide: '在 Windows 上安装插件、Node.js 22 或更高版本及所选执行引擎，然后复检。', link: helpLinks.plugins,
    });
  } else if (Number(process.versions.node.split('.')[0]) < 22) {
    add('runtime', '运行环境', 'error', '插件需要 Node.js 22 或更高版本，当前为 ' + process.versions.node + '。', {
      guide: '安装新版 Node.js，打开新终端运行 node -v 确认版本。' + (engine === 'dsh' ? harnessNode : '') + reload,
      link: helpLinks.node,
    });
  } else add('runtime', '运行环境', 'ok', 'Windows · Node.js ' + process.version);
  await checkFiles(add, launcher, worker, pluginVersion);
  try {
    await mkdir(dataRoot, { recursive: true });
    await probeDirectory(dataRoot);
    add('data', '插件数据目录', 'ok', '临时文件读写和清理正常。');
  } catch (error) {
    folderFailure(add, 'data', '插件数据目录', dataRoot, error);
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
  } catch (error) {
    add('shell', 'Windows PowerShell', 'error', timedOut(error)
      ? 'powershell.exe 启动超时。' : '无法运行 powershell.exe，请检查系统安装和 PATH。', {
      guide: '在新终端运行 where.exe powershell.exe，再运行 powershell.exe -NoProfile -Command Get-Host。' +
        '若找不到命令，请检查系统自带的 Windows PowerShell 及其 PATH。若被策略限制，请联系管理员。' + reload,
      link: helpLinks.powershell,
    });
  }
  if (engine === 'claude') {
    const guide = '在新终端运行 where.exe claude 和 claude --version。请使用 2.1.327 或更高版本，并通过 claude auth status 核对登录。' + reload;
    try {
      const version = await probeClaude({ workspace: project?.workspace });
      const [major, minor, patch] = version.split('.').map(Number);
      if (major < 2 || (major === 2 && (minor < 1 || (minor === 1 && patch < 327)))) {
        add('cli', 'Claude Code CLI', 'error', '请升级 Claude Code CLI 至 2.1.327 或更高版本。', { guide, link: helpLinks.claude });
      } else if (!findCli('claude-agent-acp')) {
        add('cli', 'Claude Code CLI', 'error', '未找到 claude-agent-acp。', {
          guide: '运行 npm install -g @agentclientprotocol/claude-agent-acp@0.118.1，并用 where.exe claude-agent-acp 核对 PATH。' + reload,
          link: helpLinks.claude,
        });
      } else add('cli', 'Claude Code CLI', 'ok', '版本 ' + version + '。未验证登录或模型连接。');
    } catch (error) {
      add('cli', 'Claude Code CLI', 'error', timedOut(error)
        ? 'claude --version 运行超时。' : '无法读取 claude --version，请检查安装和 PATH。', { guide, link: helpLinks.claude });
    }
    return { checks, checkedAt: Date.now(), pluginVersion, project, engine };
  }
  if (engine === 'dsh') {
    try {
      const version = await probeDsh({ workspace: project?.workspace });
      add('cli', 'DeepSeek Harness CLI', 'ok', '版本 ' + version + '。配置为 ' + describeHarness(harness) + '。未验证模型连接。');
    } catch (error) {
      const reason = timedOut(error) ? 'dsh --version 运行超时。' : '无法读取 dsh --version，请检查安装和 PATH。';
      // The CLI may use a different Node installation from this plugin.
      add('cli', 'DeepSeek Harness CLI', 'error', reason, {
        guide: '在新终端运行 where.exe dsh、node -v 和 dsh --version。确认 PATH 指向支持 ACP 的版本。' +
          harnessNode + reload,
        link: helpLinks.harness,
      });
    }
    if (checks.some((item) => item.id === 'cli' && item.status === 'ok')) {
      await checkHarnessModel(add, project, harness.dshModel);
    }
    return { checks, checkedAt: Date.now(), pluginVersion, project, engine };
  }
  // A provider can finish loading between OpenCode's CLI and catalog reads.
  // Repeat the entire read once in the same scope. Never merge snapshots.
  async function probeOpenCode(id, read, incomplete) {
    try {
      const first = await read();
      if (!incomplete?.(first)) return first;
    } catch (error) {
      if (!timedOut(error)) throw error;
    }
    rechecked.add(id);
    await delay(650);
    return read(8_000);
  }

  let cliReady = false;
  if (shellReady) {
    try {
      const output = await probeOpenCode('cli', timeout => powershell(['-File', launcher, '-CliVersion',
        ...(project ? ['-Workspace', project.workspace] : [])], timeout));
      if (output === 'UNSUPPORTED_ACP') {
        add('cli', 'OpenCode CLI', 'error', '当前 OpenCode 不支持 opencode acp。', {
          guide: '请升级 OpenCode CLI 并用 opencode acp --help 检查 ACP 支持。', link: helpLinks.opencode,
        });
      } else {
        const version = versionLine(output);
        if (!version) throw new Error('No version');
        cliReady = true;
        add('cli', 'OpenCode CLI', 'ok', '版本 ' + version);
      }
    } catch (error) {
      add('cli', 'OpenCode CLI', 'error', timedOut(error)
        ? '读取 OpenCode 版本超时。' : '无法读取版本，请检查 PATH 和启动脚本。', {
        guide: '在新终端运行 where.exe opencode 和 opencode --version。确认 PATH 包含 opencode.cmd 或 opencode.exe 所在目录。' +
          '若仅插件失败，请检查启动脚本权限和工作目录。' + reload,
        link: helpLinks.opencode,
      });
    }
  } else add('cli', 'OpenCode CLI', 'warning', '已跳过版本检查。', {
    guide: '先按 Windows PowerShell 项的提示恢复 powershell.exe，再运行自检。',
  });

  if (cliReady) {
    try {
      const current = project ? project.model : selectedModel();
      const [model, variant] = current.split('#');
      const { models, variants, names } = await probeOpenCode('models',
        async timeout => modelChoices(await listModels(launcher, modelSchema, project?.workspace, timeout)),
        catalog => !catalog.models.length || (model && !catalog.models.includes(model)) ||
          (variant && !catalog.variants[model]?.includes(variant)));
      const display = names[model] ? names[model] + ' · ' + current : current;
      if (!models.length) add('models', '执行模型', 'warning', '未列出模型，请检查 OpenCode 供应商配置。', {
        guide: '在 OpenCode 中使用 /connect 配置供应商，在相同目录运行 opencode models，确认有可用模型后再刷新列表。',
        link: helpLinks.providers, navigate: 'models',
      });
      else if (model && !models.includes(model)) {
        add('models', '执行模型', 'warning', '当前模型 ' + model + ' 未在列表中。', {
          guide: '在相同目录运行 opencode models，核对供应商与模型 ID。刷新列表后重新选择模型或改用默认设置。',
          link: helpLinks.models, navigate: 'models',
        });
      } else if (variant && !variants[model]?.includes(variant)) {
        add('models', '执行模型', 'warning', display + ' 未列出已选执行等级 ' + variant + '。', {
          guide: '刷新模型列表，选择该模型支持的等级。若当前 CLI 未提供等级列表，可将执行等级改为默认。',
          link: helpLinks.models, navigate: 'models',
        });
      } else {
        add('models', '执行模型', 'ok', '已列出 ' + models.length + ' 个模型。' +
          (current ? '包含当前选择 ' + display + '。' : '跟随 OpenCode 默认设置。') + '未验证模型连接。');
      }
    } catch (error) {
      const message = timedOut(error) ? '读取模型列表超时。'
        : error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? '模型列表输出过大。' : '无法读取模型列表。';
      add('models', '执行模型', 'error', message, {
        guide: '在相同目录运行 opencode models，检查供应商配置、项目配置和网络。确认命令正常返回后刷新列表。',
        link: helpLinks.providers, navigate: 'models',
      });
    }
  } else add('models', '执行模型', 'warning', 'CLI 暂不可用，已跳过模型检查。', {
    guide: '先解决上方的 PowerShell 或 OpenCode CLI 问题，再运行自检。',
  });

  return { checks, checkedAt: Date.now(), pluginVersion, project, engine };
}
