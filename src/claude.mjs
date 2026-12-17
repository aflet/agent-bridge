import { execFile } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { denial, readyFile, recordActivity, writesTestCode } from '../skills/opencode-execute/guard/test-writes.mjs';
import { cliCommand, findCli } from './cli.mjs';
import { isClaudeModel } from './engines.mjs';

function command(args, env) {
  const cli = findCli('claude', env);
  if (!cli) throw new Error('未找到 Claude Code CLI，请先将 claude 加入 PATH。');
  return cliCommand(cli, args, env);
}

export async function probeClaude({ workspace, env = process.env } = {}) {
  const { file, args, options } = command(['--version'], env);
  const { stdout } = await promisify(execFile)(file, args, { ...options, cwd: workspace, timeout: 15_000, maxBuffer: 65536 });
  const version = stdout.match(/^\s*v?(\d+\.\d+\.\d+)\b/m)?.[1];
  if (!version) throw new Error('无法读取 Claude Code 版本。');
  return version;
}

// The same worker entry point ships in both source and ZIP builds. Keep
// hook settings task-local and pass paths as data, never as shell source.
function guardSettings(env) {
  env.AGENT_BRIDGE_NODE = process.execPath.replaceAll('\\', '/');
  env.AGENT_BRIDGE_WORKER = fileURLToPath(new URL('./worker.mjs', import.meta.url)).replaceAll('\\', '/');
  const hooks = [{ hooks: [{ type: 'command', command: '"$AGENT_BRIDGE_NODE" "$AGENT_BRIDGE_WORKER" --claude-hook' }] }];
  return { hooks: { SessionStart: hooks, PreToolUse: hooks } };
}

export async function claudeHook() {
  const scratch = process.env.OPENCODE_TASK_TEMP;
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  const event = JSON.parse(input);
  if (event.hook_event_name === 'SessionStart') {
    writeFileSync(path.join(scratch, readyFile), 'ready');
  } else if (event.hook_event_name === 'PreToolUse' &&
      writesTestCode(event.tool_name.toLowerCase(), event.tool_input, scratch)) {
    recordActivity(scratch, { type: 'testBlocked' });
    process.stdout.write(JSON.stringify({ hookSpecificOutput: {
      hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: denial,
    } }));
  }
}

export function claudeLaunch({ env, noTestCode, maxOutputTokens, claudeModel }) {
  if (claudeModel != null && !isClaudeModel(claudeModel)) throw new Error('Claude Code 模型标识无效。');
  const cli = findCli('claude', env);
  if (!cli) throw new Error('未找到 Claude Code CLI，请先将 claude 加入 PATH。');
  const adapter = findCli('claude-agent-acp', env);
  if (!adapter) throw new Error('未找到 claude-agent-acp。请运行 npm install -g @agentclientprotocol/claude-agent-acp@0.118.1 并重启宿主。');
  const runtime = { ...env };
  // The adapter needs a native executable even when PATH contains an npm shim.
  const binary = cli.endsWith('.cmd') ? path.join(path.dirname(cli), 'node_modules/@anthropic-ai/claude-code/bin/claude.exe') : cli;
  if (existsSync(binary)) runtime.CLAUDE_CODE_EXECUTABLE ||= binary;
  if (maxOutputTokens != null) runtime.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(maxOutputTokens);
  const options = { allowDangerouslySkipPermissions: false, strictMcpConfig: true, persistSession: false,
    ...(claudeModel && { model: claudeModel }),
    ...(noTestCode && { settings: guardSettings(runtime) }),
  };
  return { ...cliCommand(adapter, [], runtime), meta: { claudeCode: { options } } };
}

// CLI diagnostics and tool results can contain paths, credentials or source.
// Only surface known failure categories and the final successful answer.
export function claudeIssue(text) {
  if (/authenticat|not logged in|invalid api key|please run .*login|\b401\b/i.test(text))
    return 'Claude Code 认证失败，请在终端运行 claude auth status 并核对登录或 API 配置。';
  if (/rate.limit|quota|usage limit|\b429\b/i.test(text)) return 'Claude Code 请求受限，请检查用量或稍后重试。';
  if (/unknown option|invalid choice/i.test(text)) return '请升级 Claude Code CLI 至 2.1.327 或更高版本。';
  return '';
}
