import { locale, t } from './i18n.mjs';

export const translations = new Map([
  ['最大输出 Token', 'Max output tokens'],
  ['留空继承全局', 'Blank inherits global'],
  ['单次请求的上限。推理可能占用额度，实际输出受模型限制。', 'Per request. Reasoning may count toward this limit. Model limits apply.'],
  ['插件更新', 'Plugin updates'],
  ['关闭升级提示', 'Dismiss upgrade notice'],
  ['关闭更新面板', 'Close updates'],
  ['更新日志', 'Release notes'],
  ['每天自动检查', 'Check daily'],
  ['更新通道', 'Update channel'],
  ['稳定版', 'Stable'],
  ['检查更新', 'Check for updates'],
  ['确认安装', 'Confirm install'],
  ['Orchestrator 模式', 'Orchestrator mode'],
  ['执行器功能', 'Agent Bridge navigation'],
  ['设置', 'Settings'],
  ['任务管理', 'Task manager'],
  ['任务', 'Tasks'],
  ['管理', ''],
  ['任务历史', 'Task history'],
  ['历史', 'History'],
  ['环境自检', 'Environment check'],
  ['环境', ''],
  ['自检', 'Check'],
  ['配置范围', 'Settings scope'],
  ['全局默认', 'Global defaults'],
  ['项目配置', 'Project settings'],
  ['项目工作目录', 'Workspace'],
  ['最近使用或已配置的项目', 'Recent or configured projects'],
  ['输入项目的绝对路径', 'Enter the full project path'],
  ['项目绝对路径', 'Full project path'],
  ['读取', 'Load'],
  ['按工作目录匹配，子目录可单独配置。', 'Settings apply to this folder. Subfolders can have their own settings.'],
  ['暂停此项目的新委托和重试', 'Pause new tasks and retries for this project'],
  ['项目执行引擎', 'Project engine'],
  ['继承全局引擎', 'Use global engine'],
  ['推理等级', 'Reasoning effort'],
  ['智能体团队协作', 'Agent teams'],
  ['继承全局', 'Use global setting'],
  ['项目执行模型', 'Project model'],
  ['项目执行等级', 'Project effort'],
  ['项目产物目录', 'Project output folder'],
  ['继承全局目录', 'Use global output folder'],
  ['相对路径从项目目录算起。', 'Relative paths start in the project folder.'],
  ['项目检查命令', 'Project check command'],
  ['可留空，例如 npm.cmd test', 'Optional, e.g. npm.cmd test'],
  ['方案授权后在项目目录执行一次。Antigravity 审查结果。', 'Runs once in the project folder if authorized in the plan. Antigravity reviews the result.'],
  ['检查时限（秒）', 'Timeout (seconds)'],
  ['保存项目配置', 'Save settings'],
  ['恢复继承', 'Use defaults'],
  ['执行引擎', 'Execution engine'],
  ['下次委托生效', 'Applies to the next task'],
  ['产物与日志', 'Output and logs'],
  ['跟随 Harness', 'Harness default'],
  ['开启后由 Harness 按需分工，可能增加模型用量。', 'Harness can delegate as needed. This may increase token usage.'],
  ['默认继承全局，开启后由 Harness 按需分工。', 'Uses the global setting by default. When on, Harness can delegate as needed.'],
  ['执行模型', 'Model'],
  ['随引擎保存', 'Saved per engine'],
  ['跟随 OpenCode 默认', 'OpenCode default'],
  ['跟随 Claude Code 默认', 'Claude Code default'],
  ['需安装 claude-agent-acp。可填 sonnet、opus 或完整模型 ID，留空使用本机默认模型。', 'Requires claude-agent-acp. Enter sonnet, opus or a full model ID. Leave blank for the local default.'],
  ['刷新模型列表', 'Refresh model list'],
  ['执行等级', 'Effort'],
  ['随模型切换', 'Varies by model'],
  ['默认产物目录', 'Default output folder'],
  ['自动保存', 'Autosaved'],
  ['相对路径从工作目录算起，留空使用默认目录。', 'Relative paths start in the workspace. Leave blank to use the default.'],
  ['日志自动清理', 'Log retention'],
  ['保留 7 天', '7 days'],
  ['保留 30 天', '30 days'],
  ['保留 90 天', '90 days'],
  ['永久保留', 'Keep forever'],
  ['更改后立即清理过期日志，保留任务记录和产物。', 'Changing this removes expired logs immediately. Task history and outputs are kept.'],
  ['执行中', 'Running'],
  ['排队中', 'Queued'],
  ['并发上限', 'Limit'],
  ['共用工作目录或产物目录的任务依次执行。', 'Tasks sharing a workspace or output folder run one at a time.'],
  ['按项目筛选', 'Filter by project'],
  ['全选当前列表', 'Select all'],
  ['取消', 'Cancel'],
  ['停止所选', 'Stop selected'],
  ['暂无运行或排队中的任务', 'No running or queued tasks'],
  ['本机任务', 'Local tasks'],
  ['刷新历史', 'Refresh'],
  ['上一页', 'Previous'],
  ['下一页', 'Next'],
  ['本机环境', 'Local environment'],
  ['运行自检', 'Run check'],
  ['自检范围', 'Check scope'],
  ['全局，或输入项目绝对路径', 'Global, or enter a full project path'],
  ['自检和本地修复不调用模型。AI 修复需确认发送到当前 Antigravity 会话，会消耗模型用量。', 'Checks and local repairs use no tokens. AI repair sends a request to this Antigravity chat after you confirm and uses model tokens.'],
  ['配置与帮助', 'Setup and help'],
  ['执行状态', 'Task status'],
  ['读取中', 'Loading'],
  ['刷新状态', 'Refresh'],
  ['重试任务', 'Retry'],
  ['停止执行', 'Stop'],
  ['交接方案', 'Handoff plan'],
  ['执行结果', 'Results'],
]);

// Capture template nodes once before rendering. Never scan or translate user data.
export function templateLabels() {
  const entries = [];
  const root = document.querySelector?.('main');
  if (!root) return () => {};
  function capture(node) {
    const zh = node.nodeValue.trim();
    if (translations.has(zh)) entries.push([node, node.nodeValue, node.nodeValue.replace(zh, translations.get(zh))]);
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) capture(walker.currentNode);
  for (const el of root.querySelectorAll('[title],[aria-label],[placeholder]')) {
    for (const attr of ['title', 'aria-label', 'placeholder']) {
      if (el.hasAttribute(attr)) capture(el.getAttributeNode(attr));
    }
  }
  return () => {
    document.documentElement.lang = locale();
    for (const [node, zh, en] of entries) node.nodeValue = t(zh, en);
  };
}
