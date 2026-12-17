import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { read, scenario, ticket } from './helpers.mjs';

const windows = { skip: process.platform !== 'win32' && '需要 Windows' };
function engines(t) {
  const s = scenario(t);
  const cli = path.join(s.env.PATH.split(path.delimiter)[0], 'dsh.cmd');
  const script = fileURLToPath(new URL('./fixtures/harness.cjs', import.meta.url));
  fs.writeFileSync(cli, '@echo off\r\n"' + process.execPath + '" "' + script + '" %*\r\nexit /b %ERRORLEVEL%\r\n');
  return s;
}

async function project(a, workspace, changes) {
  const res = await a.call('project', { panel: a.panel, workspace, action: changes ? 'save' : 'read',
    overrides: changes && { paused: false, model: null, outputDirectory: null, ...changes } });
  assert.ok(!res.isError, res.content[0].text);
  return res.structuredContent;
}

test('Harness 失败后手动改用 OpenCode，仅切换本次模型，保留原方案、目录、会话及已授权的检查', windows, async (t) => {
  const s = engines(t);
  const [a, b] = await Promise.all([s.start(), s.start()]);
  await a.settings({ enabled: true, engine: 'dsh', dshTeam: true, dshEffort: 'max', model: 'fake/b', outputDirectory: '原目录' });
  const request = { workspace: s.workspace, requestId: randomUUID(), conversationId: randomUUID(), plan: {
    goal: '首次失败', steps: ['保留要求'.repeat(120)],
    managedChecks: [{ name: '检查', command: 'Add-Content -Path ./checked.txt -Value once' }],
  } };
  const parent = ticket(await a.call('execute_plan', request));
  assert.equal((await a.until(parent)).status, 'failed');
  assert.equal((await a.status(parent)).retryEngine, 'opencode');
  const original = read(s.file(parent, 'task.json'));
  const priorResult = read(s.file(parent, 'result.json'));
  assert.deepEqual(s.jobs(), [parent]);
  const settings = await project(a, s.workspace, {
    engine: 'dsh', model: 'fake/project#max', outputDirectory: '新目录', opencodeMaxOutputTokens: 41600,
    verifier: { command: 'throw "unexpected check"', timeoutSeconds: 10 },
  });
  const retry = { ticket: parent, engine: 'opencode' };
  const responses = await Promise.all([a, b].map((c) => c.call('job_retry', retry)));
  const next = responses[0].structuredContent?.ticket;
  for (const res of responses) {
    assert.ok(!res.isError, res.content[0].text);
    assert.equal(res.structuredContent.engine, 'opencode');
    assert.equal(res.structuredContent.ticket, next);
  }
  assert.equal((await a.until(next)).status, 'done');
  const copy = read(s.file(next, 'task.json'));
  for (const field of ['workspace', 'outputDirectory', 'plan', 'conversationId', 'reviewOwner', 'managedChecks', 'verifier']) {
    assert.deepEqual(copy[field], original[field], field);
  }
  assert.equal(copy.retryOf, parent);
  assert.equal(copy.model, 'fake/project#max');
  assert.equal(copy.maxOutputTokens, 41600);
  assert.equal(copy.dshEffort, undefined);
  assert.equal(copy.dshTeam, undefined);
  const { args, model: actualModel } = read(path.join(s.workspace, 'calls.jsonl'));
  assert.deepEqual(args, ['acp']);
  assert.equal(actualModel, copy.model);
  assert.equal(fs.readFileSync(path.join(s.workspace, 'checked.txt'), 'utf8').trim(), 'once');
  assert.deepEqual(await project(a, s.workspace), settings);
  assert.deepEqual(read(s.file(parent, 'result.json')), priorResult);
  assert.deepEqual(read(s.file(parent, 'task.json')), original);
  assert.equal((await a.status(parent)).retryTicket, next);
  assert.equal((await a.status(parent)).retryEngine, undefined);
  assert.equal(ticket(await a.call('execute_plan', request)), parent);
  const stale = await b.call('job_retry', { ticket: parent });
  assert.ok(stale.isError);
  assert.match(stale.content[0].text, /已用 OpenCode 重试/);
  assert.equal(s.jobs().length, 2);
});

test('OpenCode 失败后手动改用 Harness，检查开关和项目暂停，合并全局等级和项目团队选项', windows, async (t) => {
  const s = engines(t);
  const a = await s.start();
  await a.settings({ enabled: true, model: 'fake/a#high', dshEffort: 'max', dshTeam: true });
  const parent = ticket(await a.delegate('fail-once'));
  assert.equal((await a.until(parent)).status, 'failed');
  assert.equal((await a.status(parent)).retryEngine, 'dsh');
  const retry = (engine = 'dsh') => a.call('job_retry', { ticket: parent, engine });
  assert.ok((await retry('unknown')).isError);
  await a.settings({ enabled: false });
  assert.match((await retry()).content[0].text, /关闭/);
  await a.settings({ enabled: true });
  await project(a, s.workspace, { paused: true });
  assert.match((await retry()).content[0].text, /暂停/);
  assert.deepEqual(s.jobs(), [parent]);
  const settings = await project(a, s.workspace, { engine: 'opencode', dshTeam: false });
  const res = await retry();
  assert.ok(!res.isError, res.content[0].text);
  const next = res.structuredContent.ticket;
  assert.equal((await a.until(next)).status, 'done');
  const copy = read(s.file(next, 'task.json'));
  assert.equal(copy.engine, 'dsh');
  assert.equal(copy.model, undefined);
  assert.equal(copy.dshEffort, 'max');
  assert.equal(copy.dshTeam, false);
  assert.doesNotMatch(JSON.stringify(read(path.join(s.workspace, 'harness.jsonl'))), /fake\/a/);
  assert.deepEqual(await project(a, s.workspace), settings);
  assert.ok((await a.call('job_retry', { ticket: next, engine: 'opencode' })).isError);
  assert.equal((await retry()).structuredContent.ticket, next);
  assert.equal(s.jobs().length, 2);
});

test('旧任务在不同窗口同时请求两种引擎只启动一次，落选窗口明确提示实际引擎', windows, async (t) => {
  const s = engines(t);
  const [a, b] = await Promise.all([s.start(), s.start()]);
  await a.settings({ enabled: true, engine: 'dsh', model: 'fake/b' });
  const parent = randomUUID();
  fs.mkdirSync(path.dirname(s.file(parent, 'task.json')), { recursive: true });
  fs.writeFileSync(s.file(parent, 'task.json'), JSON.stringify({ workspace: s.workspace, plan: '旧任务', model: 'fake/a' }));
  fs.writeFileSync(s.file(parent, 'result.json'), JSON.stringify({ status: 'startup_failed' }));
  const results = await Promise.all([
    a.call('job_retry', { ticket: parent, engine: 'dsh' }),
    b.call('job_retry', { ticket: parent, engine: 'opencode' }),
  ]);
  const winner = results.findIndex((res) => !res.isError);
  assert.notEqual(winner, -1);
  const { ticket: next, engine } = results[winner].structuredContent;
  assert.equal(engine, winner ? 'opencode' : 'dsh');
  assert.ok(results[1 - winner].isError);
  assert.match(results[1 - winner].content[0].text, winner ? /已用 OpenCode 重试/ : /已用 DeepSeek Harness 重试/);
  assert.equal((await a.until(next)).status, 'done');
  assert.equal(read(s.file(next, 'task.json')).model, winner ? 'fake/a' : undefined);
  assert.equal(s.jobs().length, 2);
  assert.equal(fs.existsSync(path.join(s.workspace, 'calls.jsonl')), engine === 'opencode');
  assert.equal(fs.existsSync(path.join(s.workspace, 'harness.jsonl')), engine === 'dsh');
});
