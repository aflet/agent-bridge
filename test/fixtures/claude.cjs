const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log((process.env.FAKE_CLAUDE_VERSION || '2.1.348') + ' (Claude Code)');
  process.exit(0);
}
function hook(input) {
  const { AGENT_BRIDGE_NODE, AGENT_BRIDGE_WORKER } = process.env;
  const result = spawnSync(AGENT_BRIDGE_NODE, [AGENT_BRIDGE_WORKER, '--claude-hook'], {
    input: JSON.stringify(input), encoding: 'utf8', windowsHide: true,
  });
  if (result.status !== 0) throw new Error('hook failed');
  return result.stdout && JSON.parse(result.stdout).hookSpecificOutput.permissionDecision;
}
if (args.length) process.exit(14);
let guarded = false;
require('./acp.cjs')({
  sessionId: 'local',
  choices(id, controls) {
    const list = values => values.map(value => ({ value, name: value, description: 'PRIVATE_TOKEN' }));
    if (id === 'model') return list(['default', 'sonnet', 'opus', 'sonnet[1m]', 'provider/flash[1m]']);
    if (id === 'effort') return list(controls.model === 'sonnet' ? ['default', 'high'] : ['default', 'low', 'medium', 'high', 'xhigh', 'max']);
  },
  setup(created) {
    const hooks = created._meta.claudeCode.options.settings?.hooks;
    guarded = Boolean(hooks?.SessionStart && hooks?.PreToolUse);
    if (guarded && !process.env.FAKE_NO_GUARD) hook({ hook_event_name: 'SessionStart' });
  },
  prompt({ prompt, created, controls, text, tool, result, fail }) {
    const options = created._meta.claudeCode.options;
    const blocked = guarded && hook({ hook_event_name: 'PreToolUse', tool_name: 'Write',
      tool_input: { file_path: 'regression.test.js', content: 'blocked' } });
    fs.appendFileSync('claude.jsonl', JSON.stringify({ args, prompt, blocked, controls, options,
      tokens: process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS,
      attachments: fs.readdirSync('.').filter(f => f.startsWith('.opencode-handoff-')),
    }) + '\n');
    const file = path.resolve('产物.txt');
    text('[SUCCESS] INTERMEDIATE_SECRET', 'draft');
    tool('Write', 'in_progress', { file_path: file, content: 'PRIVATE_CONTENT' }, undefined, 'w');
    if (prompt.includes('等待停止')) return 'wait';
    if (prompt.includes('认证错误')) {
      console.error('PRIVATE_STDERR');
      return fail('Invalid API key SECRET_KEY');
    }
    if (prompt.includes('没有结果')) process.exit(0);
    fs.writeFileSync(file, 'hello');
    result('w', 'completed', 'PRIVATE_TOOL');
    const extra = process.env.FAKE_CLAUDE_EMPTY_ERROR ? '\n[UNCHECKED] 未在浏览器中打开\n[ERROR] 无' : '';
    text('[SUCCESS] 写入成功\n[CHECK] 产物.txt 已保存到工作区\n[FILE] ' + file + extra);
  },
});
