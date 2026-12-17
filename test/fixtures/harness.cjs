const fs = require('node:fs');
const path = require('node:path');
const sessionId = 'session-local-test';
const args = process.argv.slice(2);
if (args.includes('--dump-config')) {
  // A local configuration read is not a task. Preserve this custom route and limit.
  process.stdout.write([
    '- id: agent-default-model',
    '  config:',
    '    provider: fixture-provider',
    '    model: fixture-name',
    '- id: agent-team',
    '  config:',
    '    maxTasks: 13',
  ].join('\n'));
  return;
}
if (args.slice(0, 3).join(' ') !== '--profile acp --patch') process.exit(10);
require('./acp.cjs')({ sessionId, prompt({ prompt, controls, text: reply, tool, result }) {
  // Record the overlays received by the CLI before the worker removes its scratch directory.
  const patches = args.flatMap((arg, i) => arg === '--patch' ? [fs.readFileSync(args[i + 1], 'utf8')] : []);
  const call = { prompt, args, controls, patches, cwd: process.cwd(), attachments: fs.readdirSync('.').filter(f => f.startsWith('.opencode-handoff-')) };
  fs.appendFileSync('harness.jsonl', JSON.stringify(call) + '\n');
  if (prompt.startsWith('协作场景')) {
    const events = [
      { type: 'observing' },
      { type: 'role', id: 'planned', name: 'unused', role: '仅登记' },
    ];
    if (prompt.startsWith('协作场景分工')) events.push(
      { type: 'start', id: 'a', runId: 'first' },
      { type: 'role', id: 'a', name: 'waves', role: '海浪效果' },
      { type: 'end', id: 'a', runId: 'first', stopReason: 'completed' },
      { type: 'start', id: 'a', runId: 'second' },
      { type: 'end', id: 'a', runId: 'first', stopReason: 'error' },
      { type: 'end', id: 'a', runId: 'second', stopReason: 'completed' },
      { type: 'role', id: 'b', name: 'sky', role: '昼夜变化' },
      { type: 'start', id: 'b', runId: 'other' },
      { type: 'end', id: 'b', runId: 'other', stopReason: 'completed' },
    );
    if (prompt.startsWith('协作场景失败')) events.push(
      { type: 'start', id: 'c', runId: 'failed' },
      { type: 'end', id: 'c', runId: 'failed', stopReason: 'error' },
    );
    fs.writeFileSync(path.join(process.env.OPENCODE_TASK_TEMP, '.agent-bridge-activity.jsonl'),
      events.map(event => JSON.stringify(event) + '\n').join(''));
  }
  tool('pwsh', 'in_progress', { command: 'Get-Location' }, undefined, '1');
  result('1', 'completed', 'RAW_RESULT');
  reply('[ERROR] INTERMEDIATE_TEXT', 'draft');
  if (prompt.startsWith('等待停止')) return 'wait';
  if (prompt.startsWith('模拟缺失')) process.exit(0);
  const bad = prompt.startsWith('首次失败') && !fs.existsSync('retry-allowed');
  let text = '[SUCCESS] 已完成修改\n[CHECK] 检查工作目录';
  if (prompt.startsWith('生成文件')) {
    const artifact = path.resolve('中文样例.txt');
    fs.writeFileSync(artifact, '预期内容', 'utf8');
    text += '\n[FILE] ' + artifact;
  }
  reply(text);
  if (prompt.startsWith('异常退出')) process.exitCode = 3;
  if (bad) return 'cancelled';
} });
