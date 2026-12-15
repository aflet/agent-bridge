import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { dshStream } from '../src/dsh.mjs';
import { dshIssue, dshLogLine, legacyDshIssue } from '../src/dsh-errors.mjs';
import { scenario, read, ticket } from './helpers.mjs';

const session = { type: 'session', sessionId: 'session-test' };
const missing = { code: 'MISSING_CREDENTIAL',
  message: 'no API key for provider route "deepseek-official"; store DEEPSEEK_API_KEY. PRIVATE' };
const reason = { kind: 'error', error: missing };
const turn = { type: 'status', phase: 'turn_end', reason };
const final = { type: 'final', sessionId: session.sessionId, reason, text: 'PRIVATE' };
const stderr = 'dsh: ' + missing.code + ': ' + missing.message;
const legacy = 'DeepSeek Harness · 任务未完成，结束原因 error。';
const official = /MISSING_CREDENTIAL.*DEEPSEEK_API_KEY/;

test('Harness 识别终态结构化错误，缺少细节时读取 turn_end 或 stderr，不回显供应商原文', () => {
  for (const [events, tail] of [
    [[turn, final], stderr], [[final], ''], [[turn], ''],
    [[turn, { ...final, reason: { kind: 'error' } }], ''],
    [[{ type: 'error', message: 'PRIVATE' }, final], ''],
    [[{ type: 'error', message: stderr }], ''],
    [[{ type: 'error', message: 'PRIVATE' }], stderr], [[], stderr],
  ]) {
    const stream = dshStream();
    stream.observe(session);
    for (const event of events) {
      assert.doesNotMatch(dshLogLine(event, JSON.stringify(event)), /PRIVATE/);
      assert.doesNotMatch(JSON.stringify(stream.observe(event)), /PRIVATE/);
    }
    assert.match(stream.failure(1, null, tail), official);
    assert.doesNotMatch(stream.failure(1, null, tail), /PRIVATE/);
  }
  for (const text of ['no credential for provider route "custom"', 'no API key for deepseek-official; store CUSTOM_KEY']) {
    const issue = dshIssue({ code: missing.code, message: text });
    assert.match(issue, /MISSING_CREDENTIAL/);
    assert.doesNotMatch(issue, /DEEPSEEK_API_KEY|CUSTOM_KEY|custom/);
  }
});

test('Harness 按标准错误码区分供应商、额度、限流、连接和模型问题，未知详情不外传', () => {
  for (const [code, expected] of [
    ['INVALID_CREDENTIAL', /认证/], ['AUTH', /认证/], ['HTTP_401', /认证/], ['HTTP_403', /权限/],
    ['QUOTA', /额度/], ['ACCOUNT_QUOTA', /额度/], ['HTTP_402', /额度/],
    ['RATE_LIMIT', /频率/], ['HTTP_429', /频率/], ['HTTP_503', /服务/],
    ['TRANSPORT', /连接/], ['TIMEOUT', /超时/], ['UNKNOWN_MODEL', /模型不可用/],
    ['UNSUPPORTED_REASONING_EFFORT', /推理等级/],
  ]) {
    const stream = dshStream();
    stream.observe(session);
    const message = 'PRIVATE HTTP 401, Authorization: PRIVATE';
    const result = stream.observe({ ...final, reason: { kind: 'error', error: { code, message } } });
    const problem = stream.failure(1, null, stderr);
    assert.equal(result.error.message, problem);
    assert.ok(problem.includes(code));
    assert.match(problem, expected);
    assert.doesNotMatch(problem, /PRIVATE/);
  }
  assert.match(dshIssue('request ECONNRESET: PRIVATE'), /网络/);
  assert.match(dshIssue('HTTP 429: PRIVATE'), /频率/);
  for (const event of [{ type: 'error', code: 'PRIVATE', message: 'PRIVATE' },
    { ...final, reason: { kind: 'PRIVATE' } }]) {
    const stream = dshStream();
    stream.observe(session);
    assert.doesNotMatch(stream.observe(event).error.message, /PRIVATE/);
    assert.doesNotMatch(stream.failure(1), /PRIVATE/);
  }
});

test('普通工具结果、模型生成的文本和成功进程的 stderr 不触发供应商告警', () => {
  const stream = dshStream();
  stream.observe(session);
  stream.observe({ type: 'tool_call', callId: '1', tool: 'pwsh' });
  const result = { type: 'tool_result', callId: '1', status: 'error', error: missing, result: 'raw evidence' };
  const line = JSON.stringify(result);
  assert.equal(dshLogLine(result, line), line);
  stream.observe(result);
  stream.observe({ type: 'text', text: stderr });
  stream.observe({ ...final, reason: { kind: 'completed' }, text: '[SUCCESS] 完成' });
  assert.equal(stream.failure(0, null, stderr), '');
});

test('v4.2.0 旧失败记录只识别同一会话日志末尾的 final，清理后回退原提示', (t) => {
  const { workspace } = scenario(t);
  const logPath = path.join(workspace, 'opencode.log');
  const job = { engine: 'dsh', pluginVersion: '4.2.0', directory: workspace, logPath };
  const state = { status: 'failed', session: session.sessionId, problem: legacy };
  const raw = 'x'.repeat(9000) + '\n' + JSON.stringify(final) + '\n' + stderr;
  fs.writeFileSync(logPath, raw);
  assert.match(legacyDshIssue(job, state), official);
  assert.doesNotMatch(legacyDshIssue(job, state), /PRIVATE/);
  assert.equal(fs.readFileSync(logPath, 'utf8'), raw);
  assert.equal(legacyDshIssue(job, { ...state, status: 'done' }), '');
  assert.equal(legacyDshIssue(job, { ...state, session: 'other' }), '');
  assert.equal(legacyDshIssue({ ...job, engine: 'opencode' }, state), '');
  fs.appendFileSync(logPath, '\n' + 'x'.repeat(9000));
  assert.equal(legacyDshIssue(job, state), '');
  fs.unlinkSync(logPath);
  assert.equal(legacyDshIssue(job, state), '');
});

test('Harness 运行时失败在卡片、历史、回传和日志中均保留安全原因，旧记录不改写', {
  skip: process.platform !== 'win32' && '需要 Windows',
}, async (t) => {
  const s = scenario(t, { omitCLI: true });
  const bin = s.env.PATH.split(path.delimiter)[0];
  const events = [session, { type: 'status', phase: 'step_start' }, { type: 'error', message: 'PRIVATE' }, turn, final];
  const raw = events.map(event => JSON.stringify(event)).join('\n');
  fs.writeFileSync(path.join(bin, 'dsh.cmd'),
    '@echo off\r\n"' + process.execPath + '" "%~dp0fail.cjs" %*\r\nexit /b %ERRORLEVEL%\r\n');
  fs.writeFileSync(path.join(bin, 'fail.cjs'), [
    'if (process.argv.includes("--dump-config")) {',
    '  console.log("- id: agent-default-model\\n  config: {provider: custom, model: test}"); return;',
    '}',
    'process.stdin.resume().on("end", () => {',
    '  console.log(' + JSON.stringify(raw) + ');',
    '  console.error(' + JSON.stringify(stderr) + ');',
    '  process.exitCode = 1;',
    '});',
  ].join('\n'));
  const client = await s.start();
  await client.settings({ enabled: true, engine: 'dsh' });
  const receipt = await client.call('execute_plan', { workspace: s.workspace, requestId: randomUUID(),
    plan: { goal: '模拟引擎错误', steps: ['仅模拟'] } });
  const id = ticket(receipt);
  const reply = await client.call('await_result', { ticket: id });
  const card = await client.status(id);
  const history = await client.call('history', { panel: client.panel });
  assert.equal(card.status, 'failed');
  assert.equal(card.exitCode, 1);
  assert.equal(card.activity.tools, 0);
  for (const item of [card, reply.structuredContent, history.structuredContent.items[0], read(s.file(id, 'result.json'))]) {
    assert.match(item.problem, official);
    assert.doesNotMatch(JSON.stringify(item), /PRIVATE/);
  }
  const log = s.file(id, 'opencode.log');
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /PRIVATE/);
  fs.writeFileSync(log, raw);
  const taskFile = s.file(id, 'task.json');
  fs.writeFileSync(taskFile, JSON.stringify({ ...read(taskFile), pluginVersion: '4.2.0' }));
  const resultFile = s.file(id, 'result.json');
  fs.writeFileSync(resultFile, JSON.stringify({ ...read(resultFile), problem: legacy }));
  assert.match((await client.status(id)).problem, official);
  assert.match((await client.call('await_result', { ticket: id })).structuredContent.problem, official);
  assert.equal(read(resultFile).problem, legacy);
  assert.equal(fs.readFileSync(log, 'utf8'), raw);
  assert.deepEqual(s.jobs(), [id]);
});
