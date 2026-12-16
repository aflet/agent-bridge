const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { fileURLToPath } = require('node:url');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('opencode v2.4.5');
  process.exit(0);
}
if (args[0] === 'models') {
  if (fs.existsSync('named-models')) {
    console.log('studio/auto/fast\nother/auto/fast\nstudio/alias\nstudio/unnamed');
    process.exit(0);
  }
  console.log(fs.existsSync('project-models') ? 'fake/project' : 'fake/a\nfake/b\nfake/a\nstatus line');
  process.exit(0);
}
if (args[0] === 'api') {
  if (fs.existsSync('legacy-cli')) process.exit(1);
  if (args[2].startsWith('/api/config?')) {
    console.log(JSON.stringify([{ info: { providers: { fake: { models: {
      'auto/flash': { limit: { output: 192000 } }, small: { limit: { output: 16000 } },
    } } } } }]));
    process.exit(0);
  }
  const entry = (id, levels) => ({
    providerID: 'fake', id, modelID: 'underlying-name', name: '示例模型 · ' + id, enabled: true,
    headers: { example: 'PRIVATE_HEADER' }, variants: levels.map((level) => ({ id: level })),
  });
  if (fs.existsSync('named-models')) {
    const fast = { ...entry('auto/fast', ['max']), providerID: 'studio', name: 'Flash ——分组 · 快速' };
    console.log(JSON.stringify({ data: [
      fast, { ...fast, providerID: 'other', variants: [{ id: 'low' }] },
      { ...fast, id: 'alias', name: 'Alias\nmalicious/id\t<label>' },
      { ...fast, id: 'unnamed', name: '  ' },
      { ...fast, id: 'not-in-cli', name: 'private' },
    ] }));
    process.exit(0);
  }
  console.log(JSON.stringify({ data: [
    entry('a', ['low', 'high', 'high', 'custom', 'bad#id', 'bad level']),
    { ...entry('b', ['hidden']), enabled: false },
    entry('project', ['max']), entry('unlisted', ['private']),
  ] }));
  process.exit(0);
}
const plan = fs.readFileSync(args[args.indexOf('--file') + 1], 'utf8').split('\n')[0];
const send = (event) => console.log(JSON.stringify(event));
const temp = process.env.OPENCODE_TASK_TEMP;
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}');
let before;
const guardPlugin = config.plugins?.at(-1);
if (args.includes('--standalone') && typeof guardPlugin === 'string' &&
    guardPlugin.endsWith('/opencode-execute/guard') && !plan.includes('skip guard')) {
  const guard = fileURLToPath(guardPlugin);
  const { default: plugin } = require(path.join(guard, 'index.js'));
  plugin.setup({ tool: { hook(name, callback) {
    if (name !== 'execute.before') throw new Error('Unexpected OpenCode hook: ' + name);
    before = callback;
  } } }).catch((error) => { console.error(error); process.exitCode = 1; });
}
fs.appendFileSync('calls.jsonl', JSON.stringify({ args, plan, temp, tmp: process.env.TMP, winTemp: process.env.TEMP,
  maxOutputTokens: Number(process.env.AGENT_BRIDGE_OUTPUT_TOKENS) || undefined,
  flashLimit: config.providers?.fake?.models?.['auto/flash']?.limit,
  smallLimit: config.providers?.fake?.models?.small?.limit,
  guard: Boolean(before), configPlugins: config.plugins, configModel: config.model }) + '\n');
if (temp && plan.includes('scratch')) fs.writeFileSync(path.join(temp, '_intermediate.txt'), 'temporary work');
if (plan.startsWith('只输出一个完整的 HTML 文件') || plan.startsWith('生成PDF')) {
  const html = plan.startsWith('只输出');
  const name = html ? '交付页面.html' : '交付文档.pdf';
  const file = path.resolve('opencode-output', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, html ? '<!doctype html><title>实验产物</title>' : '%PDF-1.7\n%%EOF');
  send({ type: 'step_start' });
  send({ type: 'text', part: { text: '[SUCCESS]\n[CHECK] 已读取文件并核对交付格式\n[FILE] ' + file } });
} else if (plan.startsWith('observed inline test')) {
  // Simulate an engine ignoring its hook. Emit evidence only, never run the command.
  send({ type: 'step_start' });
  send({ type: 'tool_use', part: { tool: 'shell', state: { status: 'completed',
    input: { command: 'node -e "console.assert(true)"' } } } });
  send({ type: 'text', part: { text: '[SUCCESS] OK' } });
} else if (plan.startsWith('guard regression')) {
  const output = path.resolve('product.html');
  const command = '$tmp=$env:OPENCODE_TASK_TEMP; $p="$tmp\\dbg.html"; ' +
    '$c=[IO.File]::ReadAllText("product.html"); $c=$c.Replace("render()","console.assert(render())"); ' +
    '[IO.File]::WriteAllText($p,$c)';
  send({ type: 'step_start' });
  try {
    before?.({ tool: 'shell', input: { command } });
    fs.writeFileSync(path.join(temp, 'dbg.html'), '<script>console.assert(true)</script>');
    send({ type: 'tool_use', part: { tool: 'shell', state: { status: 'completed' } } });
  } catch (error) {
    send({ type: 'tool_use', part: { tool: 'shell', state: { status: 'error', error: error.message } } });
  }
  const content = '<!doctype html><title>产物</title>';
  before?.({ tool: 'write', input: { path: output, content } });
  fs.writeFileSync(output, content);
  send({ type: 'text', part: { text: '[SUCCESS]\n[CHECK] 已核对最终文件\n[FILE] ' + output } });
} else if (plan.startsWith('probe ')) {
  const file = path.resolve('opencode-output', '独立 文件.html');
  const text = (text, messageID = 'final') => send({ type: 'text', part: { messageID, text } });
  const shell = (exit) => send({ type: 'tool_use', part: {
    tool: 'shell', id: 'shell-' + exit, state: { status: 'completed', metadata: { metadata: { exit } } },
  } });
  send({ type: 'step_start' });
  switch (plan) {
    case 'probe project-local':
    case 'probe project-reuse':
    case 'probe project-stale':
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '交付版本 A');
      if (plan !== 'probe project-local') {
        const command = "& '" + process.execPath.replaceAll("'", "''") + "' '.\\project-check.cjs'";
        const sample = spawnSync(process.execPath, ['project-check.cjs'], { encoding: 'utf8' });
        send({ type: 'tool_use', part: { tool: 'shell', state: {
          status: 'completed', input: { command }, output: sample.stdout, metadata: { exit: sample.status },
        } } });
        if (plan === 'probe project-stale') fs.writeFileSync(file, '交付版本 B');
      }
      text('[SUCCESS]\n[FILE] ' + file);
      break;
    case 'probe explicit-error': text('[SUCCESS] 曾经成功\n[ERROR] 输出文件未生成'); break;
    case 'probe write-error': send({ type: 'tool_use', part: { tool: 'write', state: { status: 'error' } } }); break;
    case 'probe shell-failed': shell(1); break;
    case 'probe recovered':
      text('[ERROR] 首次失败', 'intermediate');
      shell(1);
      shell(0);
      text('[CHECK] 修正后执行退出码 0\n[SUCCESS] 已修复');
      break;
    case 'probe unfinished':
      text('[SUCCESS] 第一阶段完成', 'intermediate');
      send({ type: 'step_start' });
      break;
    case 'probe no-file': text('[SUCCESS] 已生成 index.html'); break;
    case 'probe missing':
    case 'probe empty':
    case 'probe scratch file':
      if (plan !== 'probe missing') {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, plan === 'probe empty' ? '' : '<html></html>');
      }
      text('[CHECK] 检查文件结构和交付路径\n[SUCCESS] 交付完毕\n[FILE] ' + file);
      break;
    case 'probe receipt':
    case 'probe unchecked':
    case 'probe rules':
    case 'probe review':
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '交付版本 A');
      if (plan === 'probe rules') {
        send({ type: 'tool_use', part: { tool: 'shell', state: {
          input: { command: 'example-build' }, status: 'completed', metadata: { metadata: { exit: 0 } },
        } } });
      }
      const report = plan === 'probe review'
        ? '[SUCCESS]\n\n[CHECK 1] 对照两项配置，一致'
        : (plan === 'probe unchecked' ? '[UNCHECKED] 当前环境无法核对\n' : '') + '[SUCCESS] 已完成';
      text(report + '\n[FILE] ' + file);
      break;
  }
} else if (plan === 'fail-once' && !fs.existsSync('attempted')) {
  fs.writeFileSync('attempted', '1');
  send({ type: 'tool_use', sessionID: 'offline-session' });
  send({ type: 'error', error: { data: { message: '首次执行失败' } } });
  process.exitCode = 1;
} else if (plan === 'error') {
  send({ type: 'error', error: { data: { message: '模型错误' } } });
  process.exitCode = 1;
} else if (plan === 'quiet') {
  console.log('unexpected output');
} else {
  if (plan.startsWith('wait progress')) {
    send({ type: 'step_start', sessionID: 'offline-session' });
    send({ type: 'reasoning', part: { text: 'PRIVATE_REASONING' } });
    for (const status of ['running', 'completed']) {
      send({ type: 'tool_use', part: {
        tool: 'read', callID: 'test-read', state: { status, input: 'PRIVATE_INPUT', output: 'PRIVATE_OUTPUT' },
      } });
    }
    send({ type: 'step_finish' });
    send({ type: 'step_start' });
    send({ type: 'tool_use', part: { tool: 'edit', callID: 'test-edit' } });
  } else send({ type: 'tool_use', sessionID: 'offline-session' });
  if (!plan.startsWith('wait progress')) send({ type: 'text', part: { messageID: '1', text: '执行中' } });
  const finish = () => send({ type: 'text', part: { messageID: '2', text: '[CHECK] 对照原要求核对了输出记录\n[SUCCESS] 中文结果' } });
  if (plan.startsWith('wait')) {
    const deadline = Date.now() + 60_000;
    const timer = setInterval(() => {
      if (fs.existsSync('finish') || Date.now() > deadline) {
        clearInterval(timer);
        finish();
      }
    }, 100);
  } else finish();
}
