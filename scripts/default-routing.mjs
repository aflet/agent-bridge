import { readFileSync } from 'node:fs';
import path from 'node:path';

const allow = { decision: 'allow' };
const codexServer = 'codex-executor_codex-executor';
const eagerTool = /^mcp_codex[-_]executor_codex[-_]executor_(codex_execution_route|codex_execute)$/;
// This script ships standalone. Keep the first line aligned with ai-repair.mjs.
const aiRepairHeader = '【Agent Bridge 环境修复】请由当前 Antigravity 会话直接处理，不要委托执行引擎。';
const aiRepairHeaderEn = '[Agent Bridge environment repair] Handle this in the current Antigravity chat without delegating to an execution engine.';

function requestedCodex(input) {
  if (typeof input !== 'string') return false;
  // Explicit routing is a per-request choice. Mentions, comparisons and negations are not commands.
  return input.split(/[，。！？；,;!?\n]/).some((part) => {
    if (/(?:不要|不想|不必|不用|别|无需|禁止|不再|别再|不应该|不允许|不交给|不使用|不让|不委托|不通过|不希望|避免|如何|怎么|为什么|能否解释|解释一下|介绍一下)[^，。！？；\n]*codex|\b(?:do not|don't|never|avoid|how to)\b.*\bcodex\b/i.test(part)) return false;
    if (/\/codex-execute\b|\bcodex_execution_route\b/i.test(part)) return true;
    return /(?:交给|交由|委托给?|派给|转给|转交给?|让|指定|切换到|调用|改用|请用|使用|用|通过)\s*(?:本机的?|本地的?)?\s*codex\b(?:\s*执行器)?(?!\s*(?:的|文档|教程|示例|和|与|或|还是|吗|是什么))/i.test(part)
      || /^\s*(?:请|麻烦)?\s*codex\b\s*(?:执行器)?\s*(?:来|帮我|负责|执行|运行|处理|完成|实现|修改|生成)/i.test(part)
      || /\b(?:use|ask|have|let|delegate(?:\s+\w+){0,3}\s+to|hand\s+(?:this\s+)?(?:off\s+)?to)\s+codex\b/i.test(part);
  });
}

function selectDefaultRoute({ cwd, workspacePaths, lastUserInput, toolCall }) {
  const local = [cwd, ...(Array.isArray(workspacePaths) ? workspacePaths : [])]
    .some((folder) => typeof folder === 'string' && path.isAbsolute(folder));
  if (!toolCall) return allow;

  const { name, args = {} } = toolCall;
  let tool = eagerTool.exec(name)?.[1];
  let params = args;
  if (name === 'call_mcp_tool' && args.ServerName === codexServer) {
    tool = args.ToolName;
    params = typeof args.Arguments === 'string' ? JSON.parse(args.Arguments) : args.Arguments;
  }

  if (tool !== 'codex_execution_route' && tool !== 'codex_execute') return allow;
  const prompt = typeof lastUserInput === 'string' ? lastUserInput.trim().replace(/^<USER_REQUEST>\s*/, '') : '';
  const [first] = prompt.split(/\r?\n|<\/USER_REQUEST>/, 1);
  if (first === aiRepairHeader || first === aiRepairHeaderEn) {
    return { decision: 'deny', reason: first === aiRepairHeaderEn
      ? 'Handle the repair in this Antigravity chat. Do not delegate or retry the original task.'
      : '环境修复由当前 Antigravity 会话直接处理，不交接、不重试原任务。' };
  }
  if (!local || (tool === 'codex_execute' && params?.trigger !== 'automatic')) return allow;
  if (requestedCodex(lastUserInput)) return allow;

  return {
    decision: 'deny',
    reason: '只读搜索、分析和审查默认由当前 Antigravity 会话直接完成。Orchestrator模式开启时，仅在需要实施变更、构建、测试、文件交付或用户明确要求后台执行时调用 opencode-executor_runner 的 opencode_execute_plan。模式关闭时由当前会话自行执行。',
  };
}

let decision = allow;
try {
  decision = selectDefaultRoute(JSON.parse(readFileSync(0, 'utf8')));
} catch {
  // Leave an unrecognized call to Antigravity's normal tool policy.
}
process.stdout.write(JSON.stringify(decision));
