import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { plugin, read, scenario, ticket } from './helpers.mjs';
import { forbidsTestCode, noTestCodeInstruction } from '../src/no-test-code.mjs';

const guard = path.join(plugin, 'skills', 'opencode-execute', 'guard');
const { writesTestCode } = await import(pathToFileURL(path.join(guard, 'test-writes.mjs')).href);
const windows = { skip: process.platform !== 'win32' && '需要 Windows PowerShell' };

test('禁写限制覆盖内联模拟、断言和补丁内容，同时保留现有测试与静态解析', () => {
  for (const command of [
    "@'\nconst vm=require('vm'); vm.runInContext(script, ctx);\n'@ | node -",
    '$source = @"\nconst mockCanvas = {}; vm.createContext({document:{}})\n"@\n$source | node',
    "node -e \"require('assert').strictEqual(actual, expected)\"",
    "node --eval \"const {JSDOM}=require('jsdom'); new JSDOM(html)\"",
    "node <<'JS'\nconsole.assert(x === 42)\nJS",
    'python -c "assert result == 42"',
    "python3 - <<'PY'\nimport unittest\nPY",
    'Describe "page" { It "renders" { $page | Should -Be true } }',
    "node -e \"if (!ok) throw new Error('failed')\"",
  ]) {
    for (const tool of ['pwsh', 'shell', 'bash', 'powershell']) {
      assert.equal(writesTestCode(tool, { command }), true, command);
    }
  }
  for (const command of [
    'node --check product.js', 'npm test', 'python -m pytest', 'Invoke-Pester tests',
    "node -e \"new Function(require('fs').readFileSync('product.js','utf8'))\"",
    "Get-Content app.js | Select-String 'vm.runInContext'",
    'node -e "console.log(process.version)"',
  ]) assert.equal(writesTestCode('pwsh', { command }), false, command);
  const patchText = "*** Update File: src/product.js\n+import { test } from 'node:test';";
  assert.equal(writesTestCode('execute', { code: 'vm.runInContext(script, ctx)' }), true);
  assert.equal(writesTestCode('write', { path: 'a.js', content: 'vm.runInNewContext(code, {document: {}})' }), true);
  assert.equal(writesTestCode('apply_patch', { patchText }), true);
  assert.equal(writesTestCode('apply_patch', { patchText: patchText.replace('+import', '-import') }), false);
});

test('OpenCode 动态目录仅降低过高的输出上限，保留上下文、模型名和 Max 档位', async t => {
  const { default: taskPlugin } = await import(pathToFileURL(path.join(guard, 'index.js')));
  const settings = { OPENCODE_TASK_TEMP: guard, AGENT_BRIDGE_OUTPUT_TOKENS: '92000', AGENT_BRIDGE_NO_TEST_CODE: '0' };
  for (const [key, value] of Object.entries(settings)) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = value;
  }
  const models = [
    { providerID: 'demo', id: 'auto/flash', variants: [{ id: 'max' }], limit: { context: 1000000, output: 128000 } },
    { providerID: 'demo', id: 'small', limit: { context: 64000, output: 16000 } },
  ];
  const expected = structuredClone(models);
  expected[0].limit.output = 92000;
  await taskPlugin.setup({ model: { transform: transform => transform({
    list: () => models,
    update: (provider, id, edit) => edit(models.find(m => m.providerID === provider && m.id === id)),
  }) } });
  assert.deepEqual(models, expected);
});

test('只启用本轮明确的禁写测试代码约束', () => {
  for (const text of [
    '页面能直接打开。不要写测试代码。', '不允许创建额外的临时测试页', '不要生成测试文件。',
    '无需编写任何单元测试用例。', 'Do not write any test scripts.', 'No temporary test pages.',
    noTestCodeInstruction,
  ]) assert.equal(forbidsTestCode(text), true, text);
  for (const text of [
    '补上自动化测试', '只写代码，先不要运行测试。', 'Do not run existing tests.',
    '如果明确要求不要写测试代码时，保留这条限制。', '遇到任务要求不要写测试代码时拦截，本项目请补测试。',
    '> 不要写测试代码\n实际要求补上测试。', '下面是示例\n~~~text\n不要写测试代码\n~~~',
  ]) assert.equal(forbidsTestCode(text), false, text);
});

test('工具执行前识别测试脚本、临时测试页和注入测试代码的副本，允许普通交付及现有检查', () => {
  const scratch = 'C:\\jobs\\temp';
  for (const [tool, input] of [
    ['write', { path: scratch + '\\dbg.html', content: '<!doctype html>' }],
    ['write', { path: 'src/app.test.ts', content: 'console.log("sample")' }],
    ['edit', { path: 'tests/unit.py', newString: 'pass' }],
    ['write', { path: 'src/example.mjs', content: 'import { test } from "node:test";' }],
    ['apply_patch', { patchText: '*** Begin Patch\n*** Add File: src/thing_test.go\n+package thing\n*** End Patch' }],
    ['shell', { command: '$tmp=$env:OPENCODE_TASK_TEMP; $p="$tmp\\dbg.html"; $source=[IO.File]::ReadAllText("page.html"); $source=$source.Replace("draw();","/*draw();*/"); [IO.File]::WriteAllText($p,$source)' }],
    ['shell', { command: '$p=Join-Path $env:OPENCODE_TASK_TEMP "test.html"; Set-Content -LiteralPath $p "html"' }],
    ['shell', { command: '$p=Join-Path $env:OPENCODE_TASK_TEMP "render-copy.html"; $s=Get-Content -Raw page.html; $s=$s.Replace("</body>","<script>window.__result = check()</script></body>"); [IO.File]::WriteAllText($p,$s)' }],
    ['bash', { command: 'printf "%s" "<h1>probe</h1>" > "$TMPDIR/smoke.html"' }],
    ['bash', { command: 'printf "body" > scripts/probe.py' }],
  ]) assert.equal(writesTestCode(tool, input, scratch), true, JSON.stringify({ tool, input }));
  for (const [tool, input] of [
    ['write', { path: 'output/product.html', content: '<script>render();</script>' }],
    ['write', { path: 'output/test.html', content: '<title>Final product</title>' }],
    ['write', { path: 'docs/tests/overview.md', content: 'Use import { test } from "node:test".' }],
    ['write', { path: scratch + '\\print-layout.html', content: '<h1>待打印</h1>' }],
    ['shell', { command: 'Set-Content -LiteralPath "$env:OPENCODE_TASK_TEMP\\print-layout.html" "<h1>待打印</h1>"' }],
    ['shell', { command: 'chrome --headless file:///C:/project/index.html --screenshot="$env:OPENCODE_TASK_TEMP\\verify.png"' }],
    ['shell', { command: 'node --check src/app.js; node --test test/app.test.mjs' }],
    ['shell', { command: 'Get-Content tests/spec.py > "$env:OPENCODE_TASK_TEMP\\result.txt"' }],
  ]) assert.equal(writesTestCode(tool, input, scratch), false, JSON.stringify({ tool, input }));
});

test('一次禁写测试代码的委托拦截临时页，并对成品只执行一次配置的本地验收', windows, async (t) => {
  const s = scenario(t);
  s.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ model: 'fixture/default', plugins: ['fixture-existing-plugin'] });
  const a = await s.start();
  await a.settings({ enabled: true });
  const verify = [
    "const fs = require('node:fs');",
    "if (!fs.readFileSync('product.html', 'utf8').includes('<title>')) process.exit(2);",
    "fs.appendFileSync('verified.txt', 'checked\\n');",
    "console.log('[VERIFY] ' + JSON.stringify({ checks: [{ name: 'Final document', status: 'passed' }] }));",
  ].join('\n');
  fs.writeFileSync(path.join(s.workspace, 'verify.cjs'), verify);
  const command = "& '" + process.execPath.replaceAll("'", "''") + "' '.\\verify.cjs'";
  const saved = await a.call('project', { panel: a.panel, workspace: s.workspace, action: 'save',
    overrides: { paused: false, model: null, outputDirectory: null, verifier: { command, timeoutSeconds: 15 } } });
  assert.equal(saved.structuredContent.saved, true);
  const plan = 'guard regression\n交付 product.html。不要写测试代码。\n验收：产物数=1';
  const id = ticket(await a.delegate(plan, 'once'));
  const outcome = await a.until(id, 'done');
  assert.equal(outcome.activity.testBlocked, 1);
  assert.deepEqual(outcome.artifacts, [path.join(s.workspace, 'product.html')]);
  assert.equal(outcome.projectVerification.source, 'local');
  assert.equal(outcome.projectVerification.status, 'passed');
  assert.equal(fs.readFileSync(path.join(s.workspace, 'verified.txt'), 'utf8'), 'checked\n');
  assert.equal(read(s.file(id, 'task.json')).noTestCode, true);
  const calls = fs.readFileSync(path.join(s.workspace, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].guard, true);
  assert.equal(calls[0].configPlugins[0], 'fixture-existing-plugin');
  assert.equal(calls[0].configPlugins[1], pathToFileURL(guard).href);
  assert.equal(calls[0].configModel, 'fixture/default');
  assert.match(fs.readFileSync(s.file(id, 'opencode.log'), 'utf8'), /"testBlocked":1/);
});

test('禁写测试钩子未加载时标记失败，普通任务不启用钩子', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  fs.writeFileSync(path.join(s.workspace, 'skip-guard'), '');
  const guarded = ticket(await a.delegate('guard regression skip guard\n不要写测试代码。'));
  assert.match((await a.until(guarded, 'startup_failed')).problem, /未加载禁写测试代码的工具钩子/);
  assert.ok(!fs.existsSync(path.join(s.workspace, 'calls.jsonl')));
  fs.unlinkSync(path.join(s.workspace, 'skip-guard'));
  const ordinary = ticket(await a.delegate('probe review\n交付独立产物。'));
  await a.until(ordinary, 'done');
  const records = fs.readFileSync(path.join(s.workspace, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(records.map((record) => record.guard), [false]);
  assert.equal(read(s.file(ordinary, 'task.json')).noTestCode, undefined);
});

test('禁写任务也检查本机托管命令和实际执行记录，未拦截的测试不能判为完成', windows, async t => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  const command = 'node -e "console.assert(true)"';
  for (const check of [
    { command },
    { command: 'node --check app.js', incremental: { command, file: 'version', sha256: 'f'.repeat(64) } },
  ]) {
    const result = await a.call('execute_plan', { workspace: s.workspace, requestId: crypto.randomUUID(),
      plan: { goal: '不要写测试代码。', steps: ['读取成品'], managedChecks: [{ name: '检查', ...check }] } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /检查命令包含禁写的测试代码/);
  }
  assert.deepEqual(s.jobs(), []);
  const id = ticket(await a.delegate('observed inline test\n不要写测试代码。'));
  const failed = await a.until(id, 'failed');
  assert.equal(failed.activity.testViolation, true);
  assert.match(failed.problem, /违反禁写测试代码/);
  assert.equal(failed.exitCode, 0);
});
