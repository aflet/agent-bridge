import { engineIds, engineName } from './engines.mjs';

export const aiRepairHeader = '【Agent Bridge 环境修复】请由当前 Antigravity 会话直接处理，不要委托执行引擎。';
export const aiRepairHeaderEn = '[Agent Bridge environment repair] Handle this in the current Antigravity chat without delegating to an execution engine.';

// Only fixed phrases go to chat. Never interpolate a project path, CLI output,
// model identifier, environment value, guide text or a local repair command.
function problem(item) {
  const text = typeof item.message === 'string' ? item.message : '';
  switch (item.id) {
    case 'runtime': return 'Windows 或 Node.js 版本不满足运行要求';
    case 'files': return item.status === 'warning' ? '插件运行版本与清单版本不一致' : '插件文件缺失或不可读';
    case 'settings': return '插件配置不可读或格式异常';
    case 'data': case 'workspace': case 'output': {
      const title = { data: '插件数据目录', workspace: '项目工作目录', output: '产物目录' }[item.id];
      if (/^可用空间/.test(text)) return title + '空间不足';
      if (/^(?:路径被文件占用|找不到目录|项目目录不存在|工作路径应)/.test(text)) return title + '路径无效或不可用';
      return title + '读写异常';
    }
    case 'shell': return 'Windows PowerShell 无法正常启动';
    case 'cli':
      if (item.status === 'warning') return 'PowerShell 不可用，已跳过执行引擎检查';
      if (text.includes('claude-agent-acp')) return '未找到 Claude Code ACP 适配器';
      if (text.includes('opencode acp')) return 'OpenCode 缺少 ACP 支持';
      return text.includes('超时') ? '读取 CLI 版本超时' : '无法读取 CLI 版本';
    case 'credential':
      if (item.status === 'warning') return '无法在本机确认 Harness 后台供应商的认证方式';
      return item.thirdParty ? 'Harness 第三方供应商的凭据缺失或为空' : 'DeepSeek 官方接口的凭据缺失或为空';
    case 'models':
      if (item.invalidModel || text.includes('Harness 模型')) return '所选 Harness 模型不在列表中或无法核对';
      if (/^CLI 暂不可用/.test(text)) return 'CLI 不可用，已跳过模型检查';
      if (text.includes('执行等级')) return '所选执行等级未列出';
      if (item.status === 'warning') return '所选模型或供应商没有出现在模型列表中';
      return '读取模型列表失败或超时';
    default: return '';
  }
}

export function repairPreview(scope, item, plan) {
  if (item.status !== 'error' && item.status !== 'warning') return '';
  const issue = problem(item);
  if (!issue) return '';
  const engine = engineIds.includes(scope.engine) ? engineName(scope.engine)
    : scope.language === 'en' ? 'Unknown engine' : '引擎待确认';
  if (scope.language === 'en') {
    const action = plan?.kind === 'path' ? 'restore a verified program path for this plugin'
      : plan?.kind === 'install' ? 'install the official CLI for this plugin only' : '';
    return [
      aiRepairHeaderEn,
      'Windows · ' + (scope.project ? 'Project' : 'Global') + ' · ' + engine + ' · ' +
        (item.status === 'warning' ? 'Needs review' : 'Error') + '. ' + englishIssue(issue) + '.',
      ...(action ? ['If authorized, decide whether to ' + action + '. Use only the specified tool and report the recheck outcome.'] : []),
      'Without authorization or if the tool is unavailable, give brief instructions only. Do not access or request secrets, run other commands, edit projects or retry the original task.',
    ].join('\n');
  }
  const action = plan?.kind === 'path' ? '仅为插件恢复已核实的程序路径'
    : plan?.kind === 'install' ? '为插件单独安装指定的官方 CLI' : '';
  return [
    aiRepairHeader,
    'Windows · ' + (scope.project ? '项目' : '全局') + ' · ' + engine + ' · ' +
      (item.status === 'warning' ? '待确认' : '异常') + '。' + issue + '。',
    ...(action ? ['如附有授权编号，请判断是否适合' + action + '。只用指定工具处理，依据复检结果说明是否解决。'] : []),
    '无授权编号或工具不可用时只给出简短修复步骤。不要读取或索取密钥、执行其他命令、改动项目或重试原任务。',
  ].join('\n');
}

export function repairRequest(preview, requestId) {
  if (requestId && preview.startsWith(aiRepairHeaderEn)) {
    return preview + '\nCall opencode_environment_repair at most once with requestId ' + requestId + '.';
  }
  return requestId ? preview + '\n仅可调用一次 opencode_environment_repair，requestId 为 ' + requestId + '。' : preview;
}

// The full local recheck contains paths, models and fresh action references.
// The model receives only the outcome of the selected action.
export function repairOutcome(result, id, language) {
  if (language === 'en') {
    if (result.ok) return 'The authorized action completed and the selected check passed. See the panel for other checks.';
    return 'Repair could not be confirmed. Review the diagnostics panel. Do not repeat this action.';
  }
  if (result.ok) return '已完成授权操作，该项本地复检通过。其他项目请以环境自检面板为准。';
  if (!result.report) return '未能完成复检。请回到环境自检面板重新检查，不要重复执行。';
  const issue = problem(result.report.checks.find((row) => row.id === id && row.status !== 'ok') ?? {});
  return '未确认修复成功。' + (issue ? issue + '。' : '') + '请核对面板中的解决步骤，不要重复执行。';
}

function englishIssue(issue) {
  const directory = issue.match(/^(插件数据目录|项目工作目录|产物目录)(空间不足|路径无效或不可用|读写异常)$/);
  if (directory) {
    const name = { 插件数据目录: 'Plugin data folder', 项目工作目录: 'Workspace', 产物目录: 'Output folder' }[directory[1]];
    return name + { 空间不足: ' has low disk space', 路径无效或不可用: ' has an invalid or unavailable path', 读写异常: ' could not be read or written' }[directory[2]];
  }
  return {
    'Windows 或 Node.js 版本不满足运行要求': 'Unsupported Windows or Node.js version',
    '插件运行版本与清单版本不一致': 'Running plugin version differs from the manifest',
    '插件文件缺失或不可读': 'Missing or unreadable plugin files',
    '插件配置不可读或格式异常': 'Unreadable or malformed plugin settings',
    'Windows PowerShell 无法正常启动': 'Windows PowerShell failed to start',
    'PowerShell 不可用，已跳过执行引擎检查': 'Skipped the engine check because PowerShell is unavailable',
    '未找到 Claude Code ACP 适配器': 'Claude Code ACP adapter not found',
    'OpenCode 缺少 ACP 支持': 'OpenCode lacks ACP support',
    '读取 CLI 版本超时': 'CLI version check timed out',
    '无法读取 CLI 版本': 'Could not read the CLI version',
    '无法在本机确认 Harness 后台供应商的认证方式': 'Could not verify the ACP Harness authentication method locally',
    'Harness 第三方供应商的凭据缺失或为空': 'Missing or empty Harness third-party provider credential',
    'DeepSeek 官方接口的凭据缺失或为空': 'Missing or empty DeepSeek API credential',
    'CLI 不可用，已跳过模型检查': 'Skipped the model check because the CLI is unavailable',
    '所选执行等级未列出': 'Selected effort level was not listed',
    '所选 Harness 模型不在列表中或无法核对': 'The selected Harness model was not listed or could not be verified',
    '所选模型或供应商没有出现在模型列表中': 'Selected provider or model was not listed',
    '读取模型列表失败或超时': 'Listing models failed or timed out',
  }[issue] ?? 'Environment check needs attention';
}
