// Localize the presentation copy only. The repair controller keeps its original
// report, tokens, AI request and scope. Captured paths and model IDs stay intact.
const titles = {
  runtime: 'Runtime', files: 'Plugin files', data: 'Plugin data directory', settings: 'Plugin settings',
  workspace: 'Working directory', output: 'Output directory', shell: 'Windows PowerShell',
  models: 'Execution model', credential: 'Harness model credentials',
};
const restart = ' Fully quit and reopen the host, then run the check again.';
const harnessNode = ' Harness 0.3.0-rc.2 requires Node.js 24.22.3 or later in the 24.x series, or 26.13.1 or later.';
const reinstall = 'Let active tasks finish. Reinstall from the full package for the same version and keep the plugin data directory.' + restart;

function directory(item) {
  const { id, message } = item;
  if (message === '临时文件读写和清理正常。') return ['Temporary file read, write and cleanup checks passed.'];
  const writable = /^(.+) 读写正常。$/.exec(message);
  if (writable) return [writable[1] + ' is readable and writable.'];
  const pending = /^(.+) 尚未创建。上级目录 (.+) 可写。$/.exec(message);
  if (pending) return [pending[1] + ' does not exist yet. Its parent ' + pending[2] + ' is writable.'];
  const fix = 'Check the path and drive, then select an existing folder you can read and write.';
  const detail = message.slice(message.indexOf(' · ') + 3);
  const data = id === 'data';
  switch (message.split(' · ', 1)[0]) {
    case '无法访问项目目录。': return ['Cannot access the project directory.', fix];
    case '项目目录不存在。': return ['Project directory not found.', fix];
    case '工作路径应为本机文件夹的绝对路径。': return ['Enter an absolute path to a local folder.', fix];
    case '可用空间或磁盘配额不足': return ['Out of space or over quota · ' + detail,
      'Check available disk space and your account quota. Free up space or request a higher quota, then check again.'];
    case '路径被文件占用': return ['A file occupies this path · ' + detail, data
      ? 'Quit the host, back up and rename the conflicting file, then restart once the data directory is available.'
      : 'Choose a folder. Make sure no file blocks any part of its path.'];
    case '找不到目录': return ['Directory not found · ' + detail, fix];
    case '无法完成目录读写和清理': return ['Directory read, write or cleanup check failed · ' + detail,
      'Check that the drive is writable and that you can create, read and delete temporary files here.' +
      (data ? ' For managed directories, contact your administrator.' : ' You can also choose another writable folder.')];
  }
  return [message, item.guide];
}

function modelList(item) {
  const { message } = item;
  const harnessGuide = 'Check the Harness ACP profile in the current directory, refresh the model list and select an available model.';
  if (message === '所选 Harness 模型不在当前 ACP 模型列表中，请刷新列表并重新选择。') {
    return ['The selected Harness model is missing from the ACP model list.', harnessGuide];
  }
  if (message === '无法核对所选 Harness 模型，请检查 ACP 配置后重试。') {
    return ['Could not check the selected Harness model.', harnessGuide];
  }
  const count = /^已列出 (\d+) 个模型。(?:(?:包含当前选择 (.+))|跟随 OpenCode 默认设置)。未验证模型连接。$/.exec(message);
  if (count) return [count[1] + (count[1] === '1' ? ' model listed. ' : ' models listed. ') +
    (count[2] ? 'Current selection found · ' + count[2] + '.' : 'Using the OpenCode default.') + ' Connection not tested.'];
  const missing = /^当前模型 (.+) 未在列表中。$/.exec(message);
  if (missing) return ['Model not listed · ' + missing[1],
    'Run opencode models in the same directory and check the provider and model ID. Refresh the list and choose a model or the default.'];
  const variant = /^(.+) 未列出已选执行等级 (.+)。$/.exec(message);
  if (variant) return [variant[1] + ' does not list the selected effort level ' + variant[2] + '.',
    'Refresh the list and select a supported level. Choose the default if this CLI does not list effort levels.'];
  if (message === '未列出模型，请检查 OpenCode 供应商配置。') return ['No models listed. Check the OpenCode provider settings.',
    'Use /connect in OpenCode to set up a provider. Run opencode models in the same directory, then refresh the list.'];
  if (message === 'CLI 暂不可用，已跳过模型检查。') return ['Model check skipped because the CLI is unavailable.',
    'Resolve the PowerShell or OpenCode CLI issue above, then check again.'];
  const failure = {
    '读取模型列表超时。': 'Reading the model list timed out.',
    '模型列表输出过大。': 'The model list exceeded the output limit.',
    '无法读取模型列表。': 'Could not read the model list.',
  }[message];
  return failure ? [failure, 'Run opencode models in the same directory. Check your provider, project settings and network, then refresh the list.']
    : [message, item.guide];
}

const credentialReasons = {
  '无法读取 ACP 配置': 'Could not read the ACP profile.',
  '读取 ACP 配置失败': 'Could not read the ACP profile.',
  '默认模型配置不可用': 'The default model configuration is unavailable.',
  '供应商或模型使用动态配置': 'The provider or model uses a dynamic configuration.',
  '无法核对供应商或模型标识': 'Could not verify the provider or model ID.',
  '模型或认证方式不在可核对的配置中': 'This model or authentication method requires a manual check.',
  '当前配置可能使用托管凭据': 'This configuration may use managed credentials.',
  '环境文件不可读或不适合检查': 'The environment file cannot be inspected.',
};

function credential(item, report) {
  const { status, message } = item;
  const label = message.match(/^[\w.:-]+\/[\w./:-]+ · /)?.[0] || '';
  const detail = message.slice(label.length);
  if (status === 'info') {
    return [label + 'Harness credential management detected. Credentials cannot be verified locally. If the model works, no action is needed.',
      'The check detects the credential service without reading stored keys or connecting to the model. Authentication is verified when a task runs.'];
  }
  if (status === 'warning') {
    const reason = credentialReasons[detail.split('，', 1)[0]] || 'The credential source is unknown.';
    return [label + reason + ' Could not verify credentials locally.',
      'Check the provider, authentication method and ACP profile in Harness. This warning does not block execution.'];
  }
  const external = item.thirdParty || detail.includes('当前供应商');
  if (status === 'ok') return [label + (external ? 'Provider credentials configured.' : 'DEEPSEEK_API_KEY configured.') +
    ' Key validity and model connectivity have not been tested.'];
  const key = external ? 'The provider credential' : 'DEEPSEEK_API_KEY';
  const issue = detail.includes('为空') ? key + ' is blank. Remove or replace the blank value so it does not mask other settings.'
    : key + ' is missing. Configure it and restart the host, or retry with a configured engine.';
  return [label + 'MISSING_CREDENTIAL · ' + issue,
    (external ? 'Set the local credential referenced by the provider’s apiKeyEnv. For Magpie, reconnect and sync its settings.'
      : 'Set DEEPSEEK_API_KEY locally for the official DeepSeek API.') +
    ' Restart the host and check again.' + (report.project ? '' : ' For project-only credentials, enter the project directory first.') +
    ' Never paste a key into chat.'];
}

function executable(item, report) {
  const { id, message } = item;
  if (id === 'cli' && report.engine === 'claude') {
    if (message.includes('claude-agent-acp')) return ['Could not find claude-agent-acp.',
      'Run npm install -g @agentclientprotocol/claude-agent-acp@0.118.1 and check where.exe claude-agent-acp.' + restart];
    const version = /^版本 ([\d.]+)。/.exec(message);
    if (version) return ['Version ' + version[1] + '. Sign-in and model connection not checked.'];
    return [message.includes('升级') ? 'Update Claude Code CLI to 2.1.327 or later.'
      : message.includes('超时') ? 'claude --version timed out.' : 'Could not read claude --version. Check the installation and PATH.',
    'Run where.exe claude and claude --version in a new terminal. Use 2.1.327 or later and check sign-in with claude auth status.' + restart];
  }
  const version = /^版本 ([\w.+-]+)(?:。配置为 (Harness 默认模型|\S+)(?: · 推理 (Off|Low|High|Max))?(?: · 团队(开启|关闭))?。未验证模型连接。)?$/.exec(message);
  if (version) {
    const result = ['Version ' + version[1]];
    if (version[2]) {
      result.push(version[2] === 'Harness 默认模型' ? 'Harness default model' : version[2]);
      if (version[3]) result.push('Effort ' + version[3]);
      if (version[4]) result.push(version[4] === '开启' ? 'Team on' : 'Team off');
      result.push('Connection not tested');
    }
    return [result.join(' · ')];
  }
  const timeout = message.includes('超时');
  if (id === 'shell') return [timeout ? 'PowerShell startup timed out.' : 'Cannot start powershell.exe. Check the installation and PATH.',
    'In a new terminal, run where.exe powershell.exe and powershell.exe -NoProfile -Command Get-Host. Check Windows PowerShell and PATH or ask your administrator about policy restrictions.' + restart];
  if (report.engine === 'dsh' || item.title === 'DeepSeek Harness CLI') return [
    timeout ? 'dsh --version timed out.' : 'Could not read dsh --version. Check the installation and PATH.',
    'In a new terminal, run where.exe dsh, node -v and dsh --version. Check that PATH points to a version with ACP support.' + harnessNode + restart];
  if (message.includes('acp')) return ['OpenCode does not support ACP.',
    'Update OpenCode and check opencode acp --help.'];
  if (item.status === 'warning') return ['Version check skipped.', 'Restore powershell.exe as described above, then check again.'];
  return [timeout ? 'The OpenCode version check timed out.' : 'Could not read the OpenCode version. Check PATH and the launcher.',
    'In a new terminal, run where.exe opencode and opencode --version. Check that PATH includes the folder containing opencode.cmd or opencode.exe. Check the launcher permissions and working directory.' + restart];
}

function describe(item, report) {
  const { message, guide } = item;
  switch (item.id) {
    case 'runtime': {
      if (message === '此插件需要 Windows。') return ['This plugin requires Windows.',
        'Install the plugin, Node.js 22 or later and your execution engine on Windows, then check again.'];
      const node = /^插件需要 Node.js 22 或更高版本，当前为 ([\w.-]+)。$/.exec(message);
      if (node) return ['Node.js 22 or later is required. Current version ' + node[1] + '.',
        'Upgrade Node.js and run node -v in a new terminal.' + (report.engine === 'dsh' ? harnessNode : '') + restart];
      break;
    }
    case 'settings': {
      const source = /^无法读取 (.+)，原配置已保留。$/.exec(message)?.[1];
      const root = /^请先备份 (.+)，检查相应文件是否可读、JSON 格式是否完整，或从备份恢复该文件。无需删除任务记录。$/.exec(guide)?.[1];
      if (source) return ['Could not read ' + (source === 'projects 下该项目的配置' ? 'the project settings in projects' : source) +
        '. The original settings are intact.', 'Back up ' + (root || 'the plugin data directory') +
        '. Check file permissions and JSON syntax or restore the file from backup. Keep your task history.'];
      break;
    }
    case 'files': {
      const mismatch = /^运行版本 (v[\w.+-]+) · (.+)。清单版本为 (.+)，请完整更新并重启客户端。$/.exec(message);
      if (mismatch) return ['Running ' + mismatch[1] + ' · ' + mismatch[2] + '. Manifest version ' + mismatch[3] +
        '. Update all plugin files and restart the client.', reinstall];
      return [message.replace(/^运行版本 v/, 'Running v').replace(/^插件文件缺失、损坏或不可读 · /,
        'Missing, damaged or unreadable plugin file · '), reinstall];
    }
    case 'workspace': case 'output': case 'data': return directory(item);
    case 'shell': case 'cli': return executable(item, report);
    case 'models': return modelList(item);
    case 'credential': return credential(item, report);
  }
  return [message, guide];
}

const repairGuides = new Map([
  ['此项需要手动处理。', 'This item requires manual repair.'],
  ['系统目录中的 powershell.exe 不可用，请修复 Windows PowerShell 5.1 后复检。', 'The system copy of powershell.exe is unavailable. Repair Windows PowerShell 5.1 and check again.'],
  ['当前 Windows 架构不支持自动安装。', 'Automatic installation is unavailable on this Windows architecture.'],
  ['未找到 npm，请安装含 npm 的 Node.js 后复检。', 'npm was not found. Install Node.js with npm and check again.'],
  ['需要 Node.js 24.22.3 以上的 24.x，或 26.13.1 及以上版本，请升级后复检。', 'Upgrade to Node.js 24.22.3 or later in the 24.x series, or 26.13.1 or later.'],
  ['需要 Node.js 22 或更高版本，请安装后复检。', 'Install Node.js 22 or later and check again.'],
]);

function repairDetail(detail) {
  const restore = /^找到 (OpenCode|DeepSeek Harness|Windows PowerShell) ([\w.+-]+)（(.+)）。仅为本插件和子进程恢复路径，不修改系统 PATH。$/.exec(detail);
  if (restore) return 'Found ' + restore[1] + ' ' + restore[2] + ' (' + restore[3] +
    '). Restore this path for the plugin and its child processes only. The system PATH stays unchanged.';
  const install = /^通过 npm 从官方仓库下载 (@[\w./-]+@[\w.+-]+) 及依赖，安装到插件数据目录 (.+)。首次下载可能需要数分钟。仅供本插件使用，保留现有安装和配置，不修改系统 PATH。$/.exec(detail);
  if (install) return 'Download ' + install[1] + ' and its dependencies from the official npm registry and install them in ' +
    install[2] + '. The first download may take several minutes. Only the plugin will use this copy. Existing installations, settings and system PATH stay unchanged.';
  return detail;
}

function localize(item, report) {
  const [message, guide] = describe(item, report);
  const result = { ...item, title: titles[item.id] || item.title, message };
  if (item.guide) {
    result.guide = guide;
    if (item.id === 'cli' || item.id === 'shell') {
      for (const [original, text] of repairGuides) {
        if (item.guide.startsWith(original)) result.guide = text + ' ' + result.guide;
      }
      if (item.guide.endsWith('未能生成自动修复方案，请按说明手动处理后复检。')) {
        result.guide += ' Could not prepare automatic repair. Follow the manual steps and check again.';
      }
    }
  }
  if (item.repair) {
    result.repair = { ...item.repair,
      label: item.repair.label.replace(/^恢复 (Windows PowerShell|OpenCode|DeepSeek Harness) 路径$/, 'Restore $1 path')
        .replace(/^安装 (OpenCode|DeepSeek Harness) CLI$/, 'Install $1 CLI'),
      detail: repairDetail(item.repair.detail) };
  }
  if (item.aiRepair?.detail) result.aiRepair = { ...item.aiRepair, detail: repairDetail(item.aiRepair.detail) };
  return result;
}

export function englishReport(report) {
  return { ...report, checks: report.checks.map((item) => localize(item, report)) };
}

const outcomes = new Map([
  ['修复超时，请检查网络连接或程序响应后重试。', 'Repair timed out. Check the connection or program response and retry.'],
  ['没有足够权限，请检查插件数据目录及程序的读写权限。', 'Permission denied. Check access to the plugin data directory and the program.'],
  ['磁盘空间不足，请释放空间后重试。', 'Free up disk space and retry.'],
  ['无法下载官方 npm 包，请检查网络、代理或证书设置。', 'The npm download failed. Check your network, proxy or certificate settings.'],
  ['当前 Node.js 版本或 Windows 架构不兼容，请按说明手动安装。', 'Incompatible Node.js version or Windows architecture. Follow the manual installation steps.'],
  ['修复未完成，请检查程序版本、npm 和插件数据目录。原有安装和配置已保留。', 'Repair incomplete. Check the program version, npm and the plugin data directory. Existing installations and settings are intact.'],
  ['另一个窗口正在修复环境，请稍后复检。', 'Repair is running in another window. Check again later.'],
  ['修复方案无效，请重新自检。', 'Invalid repair plan. Run the check again.'],
  ['插件修复目录不能是链接，请检查后重试。', 'The plugin repair directory cannot be a link. Check the path and retry.'],
  ['另一个窗口已更新该项，请复检后再决定是否修复。', 'Another window updated this item. Check again before repairing.'],
  ['程序版本或命令不兼容，未启用新路径。请重新自检。', 'The program version or command is incompatible. The new path was not enabled. Check again.'],
  ['修复过程中出现异常，请检查权限和磁盘空间。', 'Repair failed. Check permissions and free disk space.'],
  ['修复方案已失效，请重新运行自检。', 'This repair plan expired. Run the check again.'],
  ['自检范围或执行引擎已改变，请重新运行自检。', 'The scope or execution engine changed. Run the check again.'],
  ['正在修复环境，请等待完成后再检查。', 'Repair in progress. Wait for it to finish before checking again.'],
  ['无法完成复检，请重新运行自检。', 'Recheck failed. Run the check again.'],
  ['该项复检已通过。', 'This item passed the recheck.'],
  ['该项复检未通过，请查看解决步骤。', 'This item failed the recheck. See the troubleshooting steps.'],
  ['当前范围已改变，请重新检查。', 'The scope changed. Run the check again.'],
]);

export function englishRepairMessage(message) {
  return message.split(/(?<=。) /).map((part) => outcomes.get(part) ?? part
    .replace(/^((?:OpenCode|DeepSeek Harness) [\w.+-]+) 已安装至插件目录。$/, '$1 installed in the plugin directory.')
    .replace(/^((?:Windows PowerShell|OpenCode|DeepSeek Harness) [\w.+-]+) 路径已恢复。$/, 'Restored the path to $1.')).join(' ');
}
