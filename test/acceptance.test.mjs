import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { scenario, ticket, read } from './helpers.mjs';
import { requirements, acceptanceInstructions } from '../src/requirements.mjs';
import { commandEvidence, checkDelivery } from '../src/acceptance.mjs';
import { evaluateReport } from '../src/outcome.mjs';

const windows = { skip: process.platform !== 'win32' && '需要 Windows PowerShell' };
const evaluate = (plan, report, extra = {}) => evaluateReport({
  directory: process.cwd(), plan, spec: requirements(plan), ...extra,
}, report, true);

test('只从原任务的验收行读取条件，忽略代码示例，异常输入保守处理', () => {
  const source = [
    '已有工程，保留原约束', '~~~', '验收：文件=示例', '~~~',
    '验收：产物数=2', ' - 验收：包含=文档/一.txt | abc | xyz', '2. 验收: 不含=@ | 标记',
    '验收条件：能在现有环境继续使用', '验收：命令=example-build', '验收：文件=文档/二.txt',
  ].join('\n');
  const checks = requirements(source);
  assert.deepEqual(checks.map(c => c.kind), ['count', 'contains', 'excludes', 'review', 'command', 'file']);
  assert.equal(checks[1].text, 'abc | xyz');
  assert.equal(requirements('只修改原工程').length, 0);
  assert.equal(requirements('验收：包含=abc')[0].kind, 'invalid');
  assert.equal(requirements('验收：产物数=很多')[0].kind, 'invalid');
  assert.equal(requirements('验收：' + 'a'.repeat(513))[0].kind, 'invalid');
  assert.equal(requirements('验收：文件=a\n'.repeat(25)).at(-1).kind, 'invalid');
  const handoff = acceptanceInstructions(checks).join('\n');
  assert.match(handoff, /开始前/);
  assert.match(handoff, /逐项自检/);
  assert.match(handoff, /\[UNCHECKED\]/);
  assert.match(acceptanceInstructions([]).join('\n'), /\[CHECK\]/);
});

test('无错误占位不会替代本机验收，也不会进入结果摘要', () => {
  const report = '[CHECK] 已检查原配置文件\n[SUCCESS] 设置已更新\n[ERROR] None';
  const done = evaluate('检查配置', report);
  assert.equal(done.status, 'done');
  assert.equal(done.summary, '[SUCCESS] 设置已更新');
  assert.equal(evaluate('检查配置', report + '\n[UNCHECKED] 缺设备').status, 'unknown');
  assert.equal(evaluate('验收：产物数=1', report).status, 'unknown');
  assert.equal(evaluate('验收：文件=不存在的验证文件', report, { workspace: process.cwd() }).status, 'failed');
  assert.equal(evaluate('检查配置', report + '\n[ERROR] 无法保存').status, 'failed');
});

test('执行方自检和独立核对分开，缺失、矛盾与未核实情况不显示验收通过', () => {
  const plan = '验收：保留原行为\n验收：交互可用';
  assert.equal(evaluate(plan, '[SUCCESS] 完成').status, 'unknown');
  const partial = evaluate(plan, '[CHECK 1] 对照原行为，现有选项保持不变\n[SUCCESS] 已完成');
  assert.equal(partial.status, 'unknown');
  assert.match(partial.problem, /2 项/);
  const complete = evaluate(plan, '[CHECK 1] 核对后原选项保持不变\n[CHECK 2] 点击后选中状态改变\n[SUCCESS] 已完成');
  assert.equal(complete.status, 'done');
  assert.equal(complete.acceptance.status, 'reported');
  assert.equal(complete.summary, '[SUCCESS] 已完成');
  const missing = evaluate('验收：产物数=0\n验收：兼容现有设备', '[UNCHECKED] 缺少设备');
  assert.equal(missing.acceptance.status, 'unverified');
  assert.match(missing.acceptance.message, /缺少设备/);
  assert.deepEqual(missing.acceptance.checks.map(row => row.status), ['passed', 'unverified']);
  for (const note of ['[CHECK] OK', '[CHECK] 已通过', '[UNCHECKED] 缺少设备', '[未核实] 缺少设备']) {
    assert.equal(evaluate('按方案处理', '[SUCCESS] 已完成\n' + note).status, 'unknown');
  }
  const error = evaluate(plan, '[SUCCESS] 已完成\n[UNCHECKED] 缺设备\n[ERROR] 必要条件未满足');
  assert.equal(error.acceptance.status, 'failed');
  assert.match(error.problem, /必要条件未满足/);
  assert.doesNotMatch(error.summary, /SUCCESS/);
});

test('独占一行的完成标记沿用原验收规则，证据缺失、验收失败和明确未核实优先', () => {
  const plan = '验收：产物数=0\n验收：保留已有选项';
  const marker = '[SUCCESS]\n\n';
  const details = '[CHECK 2] 对照运行前后的选项列表，两项名称与默认值一致';
  const verified = evaluate(plan, marker + details);
  assert.equal(verified.status, 'done');
  assert.equal(verified.acceptance.status, 'reported');
  assert.deepEqual(verified.acceptance.checks.map(row => row.status), ['passed', 'reported']);
  assert.doesNotMatch(verified.summary, /\[SUCCESS\]/);
  const incomplete = evaluate(plan, marker);
  assert.equal(incomplete.status, 'unknown');
  assert.match(incomplete.problem, /缺少具体的自检依据/);
  assert.equal(evaluate(plan, marker + details + '\n[ERROR] 仍有错误').status, 'failed');
  assert.equal(evaluate(plan, marker + details + '\n[UNCHECKED] 缺少设备').status, 'unknown');
  assert.equal(evaluate('验收：产物数=1', marker).status, 'unknown');
  assert.equal(evaluate(plan.replace('产物数=0', '文件=不存在的验证文件'), marker + details, {
    workspace: process.cwd(),
  }).status, 'failed');
  assert.equal(evaluate(plan, '说明中提到 [SUCCESS]\n' + details).status, 'unknown');
});

test('命令条件只接受已观测到的精确命令及退出码，失败后同命令修正才通过', () => {
  const checks = requirements('验收：命令=example-build --release');
  const tracker = commandEvidence(checks);
  const result = () => checkDelivery({}, [], checks, new Map(), tracker.results).status;
  const observe = (command, exit) => tracker.observe({ type: 'tool_use', part: {
    tool: 'shell', state: { status: 'completed', input: { command }, metadata: { metadata: { exit } } },
  } });
  assert.equal(result(), 'unverified');
  observe('echo example-build --release', 0);
  assert.equal(result(), 'unverified');
  observe('example-build --release', 1);
  assert.equal(result(), 'failed');
  observe('example-build --release', undefined);
  assert.equal(result(), 'unverified');
  observe('example-build --release', '0');
  assert.equal(result(), 'passed');
  assert.equal(evaluate('验收：命令=example-build --release', '[CHECK 1] 已成功\n[SUCCESS] 完成').status, 'unknown');
});

test('通用文件条件按原文核对，不读取越界路径、二进制或超限内容', async (t) => {
  const s = scenario(t);
  const outputDirectory = s.newWorkspace();
  const job = { workspace: s.workspace, outputDirectory };
  const file = path.join(s.workspace, '已有 文档.txt');
  const out = path.join(outputDirectory, 'out.txt');
  fs.writeFileSync(file, '中文 abc.* | xyz');
  fs.writeFileSync(out, 'result');
  const check = (rule, files = [out]) => checkDelivery(job, files, requirements('验收：' + rule), new Map());
  assert.equal(check('文件=已有 文档.txt').status, 'passed');
  assert.equal(check('包含=已有 文档.txt | abc.*').status, 'passed');
  assert.equal(check('不含=已有 文档.txt | abc.*').status, 'failed');
  assert.equal(check('包含=已有 文档.txt | ^中文').status, 'failed');
  assert.equal(check('包含=@ | result').status, 'passed');
  assert.equal(check('文件=缺失.txt').status, 'failed');
  assert.equal(check('文件=../outside').status, 'unverified');
  assert.equal(check('产物数=2').status, 'failed');
  assert.equal(check('包含=@ | result', [out, file]).status, 'unverified');
  assert.equal(check('文件=\\\\remote\\file').status, 'unverified');
  fs.writeFileSync(file, Buffer.from([255, 254, 0, 2]));
  assert.equal(check('不含=已有 文档.txt | abc').status, 'unverified');
  fs.writeFileSync(file, Buffer.alloc(4 * 1024 * 1024 + 1, 97));
  assert.equal(check('不含=已有 文档.txt | abc').status, 'unverified');
});

test('真实交接只执行一次，历史和重连保持验收记录，手动重试仍使用原条件', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  const plan = 'probe rules\n验收：产物数=1\n验收：命令=example-build\n验收：包含=@ | 版本 A';
  const id = ticket(await a.delegate(plan, 'same'));
  const verified = await a.until(id, 'done');
  assert.equal(verified.acceptance.status, 'passed');
  assert.equal(verified.acceptance.checks.length, 3);
  assert.equal(ticket(await a.delegate(plan, 'same')), id);
  assert.equal((await a.settings()).structuredContent.last.acceptance.status, 'passed');
  assert.equal((await a.settings()).structuredContent.last.acceptance.checks, undefined);
  const attachment = fs.readFileSync(s.file(id, 'plan.md'), 'utf8');
  assert.ok(attachment.startsWith(plan));
  assert.match(attachment, /验收行从 1 编号/);
  assert.match(attachment, /只要文件，内部报告仍须保留规定的自检行/);
  assert.match(attachment, /没有错误时.*省略.*\[ERROR\]/);
  const b = await s.start();
  assert.deepEqual((await b.status(id)).acceptance, verified.acceptance);
  const history = (await b.call('history', { panel: b.panel })).structuredContent;
  assert.deepEqual(history.items[0].acceptance, verified.acceptance);
  const mismatch = ticket(await b.delegate(plan.replace('版本 A', '版本 B'), 'same'));
  assert.notEqual(mismatch, id);
  const failure = await b.until(mismatch, 'failed');
  assert.equal(failure.exitCode, 0);
  assert.equal(failure.acceptance.status, 'failed');
  assert.equal(failure.canRetry, true);
  assert.doesNotMatch(failure.summary, /SUCCESS/);
  assert.equal(s.jobs().length, 2);
  const retry = (await b.call('job_retry', { ticket: mismatch })).structuredContent.ticket;
  const last = await b.until(retry, 'failed');
  assert.equal(last.retryOf, mismatch);
  assert.deepEqual(read(s.file(retry, 'task.json')).spec, read(s.file(mismatch, 'task.json')).spec);
  const calls = fs.readFileSync(path.join(s.workspace, 'calls.jsonl'), 'utf8').trim().split('\n');
  assert.equal(calls.length, 3);
});

test('仅报告完成和文件路径时无法确认，独占一行的完成标记可配合具体自检依据交付', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  for (const [plan, expected] of [['probe receipt', 'unverified'], ['probe unchecked', 'unverified'], ['probe review\n验收：选项保持一致', 'reported']]) {
    const id = ticket(await a.delegate(plan));
    const state = await a.until(id);
    assert.equal(state.acceptance.status, expected);
    assert.equal(state.status, expected === 'reported' ? 'done' : 'unknown');
    assert.equal(state.exitCode, 0);
    assert.equal(state.artifacts.length, 1);
    assert.doesNotMatch(state.summary, /\[CHECK/);
    assert.doesNotMatch(state.summary, /^\[SUCCESS\]$/m);
  }
  assert.equal(s.jobs().length, 3);
  assert.equal(fs.readFileSync(path.join(s.workspace, 'calls.jsonl'), 'utf8').trim().split('\n').length, 3);
});
