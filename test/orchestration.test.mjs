import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { read, scenario, ticket } from './helpers.mjs';
import { evaluateReport } from '../src/outcome.mjs';
import { processIsRunning } from '../src/jobs.mjs';

const windows = { skip: process.platform !== 'win32' && '需要 Windows PowerShell' };

test('执行完成和审查缺口分别记录，缺少完成声明时保留状态未确认', () => {
  const job = { reviewOwner: 'antigravity', plan: '检查报告' };
  const gap = '[UNCHECKED] 未在实体打印机上检查。';
  const done = evaluateReport(job, '[SUCCESS] 已完成\n' + gap, true);
  assert.equal(done.status, 'done');
  assert.match(done.summary, /未核实 · 未在实体打印机上检查/);
  assert.equal(evaluateReport(job, gap, true).status, 'unknown');
  assert.equal(evaluateReport(job, '[SUCCESS] 已完成\n' + gap + '\n[ERROR] 输出缺失', true).status, 'failed');
});

test('三个引擎忽略整行无错误声明，保留未核实项，单独的无错误声明不代表完成', () => {
  for (const engine of ['opencode', 'dsh', 'claude']) {
    const job = { engine, plan: '检查报告', reviewOwner: 'antigravity' };
    const report = '[SUCCESS] 已完成\r\n[CHECK] 复核了文件结构\r\n[UNCHECKED] 浏览器渲染未核实';
    const expected = evaluateReport(job, report, true);
    assert.equal(expected.status, 'done');
    assert.match(expected.summary, /\[WARNING\] 未核实/);
    for (const marker of ['[ERROR] 无', '[ERROR] None', '**[ERROR]** NONE.', '- [错误] 无错误。',
      '错误：没有错误', '[ERROR] No errors', '[ERROR] no error', '[ERROR]  无  ']) {
      assert.deepEqual(evaluateReport(job, report + '\r\n' + marker, true), expected, marker);
      assert.equal(evaluateReport(job, marker, true).status, 'unknown', marker);
    }
    assert.equal(evaluateReport({ ...job, fileDelivery: true }, report + '\n[ERROR] 无', true).status, 'unknown');
  }
});

test('空错误行、实际错误及包含无或 None 的错误仍会阻止成功，保留第一条真实原因', () => {
  const job = { engine: 'claude', plan: '检查报告', reviewOwner: 'antigravity' };
  for (const detail of ['', '无法写入', '无权限', '无，磁盘已满', '无错误日志，但构建失败',
    'NoneType has no attribute name', 'None of the files were saved', 'No errors except a failed build']) {
    const report = ['[ERROR] 无', '[SUCCESS] 已完成', '[ERROR] ' + detail, '[ERROR] None'].join('\n');
    const result = evaluateReport(job, report, true);
    assert.equal(result.status, 'failed', detail);
    assert.ok(result.problem.includes(detail || '最终报告包含错误'), result.problem);
    assert.doesNotMatch(result.summary, /^\[ERROR\] (?:无|None)$/m);
  }
});

test('会话只接收带标签的结果，日志和代码块保留在原始记录', () => {
  const job = { reviewOwner: 'antigravity', plan: '生成修改' };
  const result = evaluateReport(job, [
    '[SUCCESS] 已更新配置',
    '工具原始输出'.repeat(900),
    '```text',
    '[ERROR] 日志示例',
    '```',
    '[CHECK] 编译通过，退出码 0',
    '[CHECK] 编译通过，退出码 0',
    '[UNCHECKED] 缺少硬件环境',
  ].join('\n'), true);
  assert.equal(result.status, 'done');
  assert.equal(result.summary, '[SUCCESS] 已更新配置\n检查 · 编译通过，退出码 0\n[WARNING] 未核实 · 缺少硬件环境');
});

const checkCommand = (mode) => "& '" + process.execPath.replaceAll("'", "''") + "' '.\\managed-check.cjs' '" + mode + "'";

test('计划检查按基线选增量或完整，只有输入和产物一致时跨任务复用', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  const baseline = 'verified toolchain and target';
  fs.writeFileSync(path.join(s.workspace, 'baseline.json'), baseline);
  fs.writeFileSync(path.join(s.workspace, 'input.c'), 'version A');
  fs.writeFileSync(path.join(s.workspace, 'managed-check.cjs'), [
    'const fs = require("node:fs");',
    'fs.appendFileSync("check-runs.txt", process.argv[2] + "\\n");',
    'fs.writeFileSync("build.out", "checked");',
    'console.log("PRIVATE_RAW_BUILD_LOG");',
  ].join('\n'));
  const check = {
    name: '构建', command: checkCommand('full'),
    incremental: { command: checkCommand('incremental'), file: 'baseline.json',
      sha256: createHash('sha256').update(baseline).digest('hex') },
    reuse: { inputs: ['input.c', 'managed-check.cjs'], outputs: ['build.out'] },
  };
  async function perform(expectedMode, requestId = randomUUID()) {
    const receipt = await a.call('execute_plan', { workspace: s.workspace, requestId,
      plan: { goal: '更新配置', steps: ['实施原方案'], managedChecks: [check, { ...check, name: '同一命令' }] } });
    assert.ok(!receipt.isError, receipt.content[0].text);
    const id = ticket(receipt);
    const result = await a.call('await_result', { ticket: id });
    assert.equal(result.structuredContent.status, 'done', result.structuredContent.report);
    assert.match(result.structuredContent.report, new RegExp('构建（' + expectedMode + '，通过，退出码 0'));
    assert.doesNotMatch(result.structuredContent.report, /PRIVATE_RAW_BUILD_LOG/);
    const state = await a.status(id);
    assert.deepEqual(state.projectVerification.checks.map((entry) => entry.mode), [expectedMode, '复用']);
    const notes = fs.readFileSync(s.file(id, 'plan.md'), 'utf8');
    assert.match(notes, /本机执行器在实施完成后运行/);
    assert.doesNotMatch(notes, /managed-check\.cjs/);
    return id;
  }
  const id = await perform('增量', 'same-turn');
  assert.equal(await perform('增量', 'same-turn'), id);
  assert.match(fs.readFileSync(s.file(id, 'opencode.log'), 'utf8'), /PRIVATE_RAW_BUILD_LOG/);
  await perform('复用');
  fs.writeFileSync(path.join(s.workspace, 'input.c'), 'version B');
  await perform('增量');
  fs.writeFileSync(path.join(s.workspace, 'build.out'), 'replaced output');
  await perform('增量');
  fs.writeFileSync(path.join(s.workspace, 'baseline.json'), 'toolchain changed');
  await perform('完整');
  assert.deepEqual(fs.readFileSync(path.join(s.workspace, 'check-runs.txt'), 'utf8').trim().split('\n'),
    ['incremental', 'incremental', 'incremental', 'full']);
});

test('指定项目配置检查时由本机执行，失败以实际退出码回传', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  const verifier = { command: 'exit 7', timeoutSeconds: 10 };
  await a.call('project', { panel: a.panel, workspace: s.workspace, action: 'save',
    overrides: { paused: false, model: null, outputDirectory: null, verifier } });
  const receipt = await a.call('execute_plan', { workspace: s.workspace, requestId: 'configured-check',
    plan: { goal: '应用已确认方案', steps: ['修改配置'], useProjectCheck: true } });
  const id = ticket(receipt);
  const result = (await a.call('await_result', { ticket: id })).structuredContent;
  assert.equal(result.status, 'failed');
  assert.match(result.report, /项目检查（执行，失败，退出码 7/);
  assert.equal((await a.status(id)).projectVerification.status, 'failed');
});

test('停止计划检查会结束本机命令并回传已停止', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  const receipt = await a.call('execute_plan', {
    workspace: s.workspace, requestId: 'stop-check',
    plan: { goal: '应用已确认方案', steps: ['修改配置'],
      managedChecks: [{ name: '测试', command: 'Start-Sleep -Seconds 45', timeoutSeconds: 50 }] },
  });
  const id = ticket(receipt);
  const deadline = Date.now() + 15_000;
  let current;
  do {
    current = await a.status(id);
    if (current.verifying) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.equal(current.verifying, true);
  assert.equal(current.canStop, true);
  await a.stop(id);
  const result = (await a.call('await_result', { ticket: id })).structuredContent;
  assert.equal(result.status, 'stopped');
  assert.equal(fs.existsSync(s.file(id, 'temp')), false);
});

test('交接立即返回会话卡，后台订阅独立等候且只执行一次', windows, async (t) => {
  const s = scenario(t);
  const [a, b] = await Promise.all([s.start(), s.start()]);
  await a.settings({ enabled: true });
  const verifier = { command: "throw 'Legacy verifier must not run'", timeoutSeconds: 5 };
  await a.call('project', { panel: a.panel, workspace: s.workspace, action: 'save',
    overrides: { paused: false, model: null, outputDirectory: null, verifier } });
  const request = {
    workspace: s.workspace, requestId: 'approved-turn', conversationId: randomUUID(),
    plan: { goal: 'wait progress', steps: ['按批准方案修复配置'], constraints: ['不要写测试代码。'],
      checks: ['核对现有配置结构'] },
  };
  const execution = { workspace: request.workspace, requestId: request.requestId, conversationId: request.conversationId };
  assert.equal((await a.call('job_status', { execution })).structuredContent.status, 'starting');
  assert.deepEqual(s.jobs(), []);
  const receipt = await a.call('execute_plan', request);
  assert.equal(receipt.structuredContent.status, 'accepted');
  const id = ticket(receipt);
  assert.deepEqual(s.jobs(), [id]);
  const running = await a.until(id, 'running');
  assert.equal(running.reviewOwner, 'antigravity');
  const inline = (await b.call('job_status', { execution })).structuredContent;
  assert.equal(inline.ticket, id);
  assert.equal(inline.status, 'running');
  assert.equal(inline.canStop, true);
  const saved = read(s.file(id, 'task.json'));
  assert.equal(saved.conversationId, request.conversationId);
  assert.equal(saved.spec, undefined);
  assert.equal(saved.noTestCode, true);
  const notes = fs.readFileSync(s.file(id, 'plan.md'), 'utf8');
  assert.match(notes, /按批准方案修复配置/);
  assert.match(notes, /核对现有配置结构/);
  assert.match(notes, /执行一次并保留结果/);
  assert.doesNotMatch(notes, /## 执行与验收/);
  await a.settings({ enabled: false });
  const duplicate = await b.call('execute_plan', { ...request, plan: { ...request.plan, steps: ['重复提交的方案'] } });
  assert.equal(ticket(duplicate), id);
  const first = a.call('await_result', { ticket: id });
  const second = b.call('await_result', { ticket: id });
  s.release();
  const [done, replay] = await Promise.all([first, second]);
  assert.equal(done.structuredContent.ticket, id);
  assert.deepEqual(done.structuredContent, replay.structuredContent);
  assert.deepEqual((await a.call('await_result', { ticket: id })).structuredContent, done.structuredContent);
  assert.equal(done.structuredContent.status, 'done');
  assert.equal(done.structuredContent.exitCode, 0);
  assert.match(done.structuredContent.report, /检查 · 对照原要求/);
  assert.match(done.content[0].text, /Antigravity 对照已批准方案和证据直接审查/);
  const final = await a.status(id);
  assert.equal(final.acceptance, undefined);
  assert.equal(final.projectVerification, undefined);
  assert.doesNotMatch(fs.readFileSync(s.file(id, 'opencode.log'), 'utf8'), /"type":"project_verification"/);
  assert.equal(fs.readFileSync(path.join(s.workspace, 'calls.jsonl'), 'utf8').trim().split('\n').length, 1);
});

test('后台委托失败会返回执行事实，开关关闭时不创建任务', windows, async (t) => {
  const s = scenario(t, { omitCLI: true });
  const a = await s.start();
  const request = { workspace: s.workspace, requestId: 'startup',
    plan: { goal: '执行已有命令', steps: ['在工作区执行已批准的命令'] } };
  assert.match((await a.call('execute_plan', request)).content[0].text, /Orchestrator模式已关闭/);
  assert.deepEqual(s.jobs(), []);
  await a.settings({ enabled: true });
  const receipt = await a.call('execute_plan', request);
  const failure = await a.call('await_result', { ticket: ticket(receipt) });
  assert.equal(failure.structuredContent.status, 'startup_failed');
  assert.match(failure.structuredContent.problem, /未找到 OpenCode CLI/);
});

test('原会话停止任务后，Windows 临时文件解锁即自动清理，完工订阅收到已停止', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  const receipt = await a.call('execute_plan', {
    workspace: s.workspace, requestId: 'stop', plan: { goal: 'wait progress', steps: ['运行检查'] },
  });
  const id = ticket(receipt);
  await a.until(id, 'running');
  const call = JSON.parse(fs.readFileSync(path.join(s.workspace, 'calls.jsonl'), 'utf8').trim());
  assert.deepEqual(call.args, ['acp']);
  const { pid } = read(s.file(id, 'progress.json'));
  const lock = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$file = [IO.File]::Open($env:OPENCODE_TEST_LOCK, 'CreateNew', 'Write', 'None'); " +
    "try { [Console]::WriteLine('locked'); [void][Console]::ReadLine() } finally { $file.Dispose() }",
  ], { windowsHide: true, env: { ...process.env, OPENCODE_TEST_LOCK: s.file(id, 'temp/locked.txt') } });
  const exited = once(lock, 'exit');
  let completion;
  try {
    const ready = await Promise.race([once(lock.stdout, 'data').then(([data]) => data.toString()), exited]);
    assert.match(String(ready), /^locked/);
    completion = a.call('await_result', { ticket: id });
    assert.ok(['stopping', 'stopped'].includes((await a.stop(id)).status));
    const deadline = Date.now() + 8000;
    while (processIsRunning(pid) && Date.now() < deadline) await delay(50);
    assert.equal(processIsRunning(pid), false);
    await delay(1800);
  } finally {
    lock.stdin.end();
    await exited;
  }
  assert.equal((await completion).structuredContent.status, 'stopped');
  const stopped = await a.status(id);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.cleanupWarning, undefined);
  assert.equal(fs.existsSync(s.file(id, 'temp')), false);
  assert.equal(fs.existsSync(s.file(id, 'temp-owner.json')), false);
});
