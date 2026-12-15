const fs = require('node:fs');
const path = require('node:path');
const send = (event) => console.log(JSON.stringify(event));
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
const input = [];
process.stdin.on('data', chunk => input.push(chunk));
process.stdin.on('end', () => {
  const prompt = Buffer.concat(input).toString('utf8');
  // Record the overlays received by the CLI before the worker removes its scratch directory.
  const patches = args.flatMap((arg, i) => arg === '--patch' ? [fs.readFileSync(args[i + 1], 'utf8')] : []);
  const call = { prompt, args, patches, cwd: process.cwd(), attachments: fs.readdirSync('.').filter(f => f.startsWith('.opencode-handoff-')) };
  fs.appendFileSync('harness.jsonl', JSON.stringify(call) + '\n');
  send({ type: 'session', sessionId, cwd: process.cwd() });
  send({ type: 'status', phase: 'step_start' });
  send({ type: 'tool_call', tool: 'pwsh', callId: '1', input: { command: 'Get-Location' } });
  send({ type: 'tool_result', callId: '1', result: 'RAW_RESULT', status: 'completed' });
  send({ type: 'text', text: '[ERROR] INTERMEDIATE_TEXT' });
  if (prompt.startsWith('等待停止')) {
    const timer = setInterval(() => {
      if (fs.existsSync('finish')) clearInterval(timer);
    }, 100);
    return;
  }
  if (prompt.startsWith('模拟缺失')) return;
  const bad = prompt.startsWith('首次失败') && !fs.existsSync('retry-allowed');
  send({ type: 'status', phase: 'step_end' });
  let text = '[SUCCESS] 已完成修改\n[CHECK] 检查工作目录';
  if (prompt.startsWith('生成文件')) {
    const artifact = path.resolve('中文样例.txt');
    fs.writeFileSync(artifact, '预期内容', 'utf8');
    text += '\n[FILE] ' + artifact;
  }
  send({ type: 'final', sessionId, text, reason: { kind: bad ? 'interrupted' : 'completed' } });
  if (prompt.startsWith('异常退出')) process.exitCode = 3;
});
