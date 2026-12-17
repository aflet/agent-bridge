import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { read, scenario, ticket } from './helpers.mjs';
import { projectCommandEvidence } from '../src/project-verifier.mjs';

const windows = { skip: process.platform !== 'win32' && '需要 Windows PowerShell' };
const projectFields = { paused: false, model: null, outputDirectory: null };
const command = "& '" + process.execPath.replaceAll("'", "''") + "' '.\\project-check.cjs'";
const fixture = new URL('./fixtures/project-check.cjs', import.meta.url);
const calls = (folder, file) => fs.readFileSync(path.join(folder, file), 'utf8').trim().split('\n').map(JSON.parse);

test('复用证据只接受完全匹配的命令事件、实际退出码和唯一的结构化报告', () => {
  const tracker = projectCommandEvidence({ command });
  const output = '[VERIFY] {"checks":[{"name":"项目检查","status":"passed"}]}';
  const event = (input, result, exit) => ({
    type: 'tool_use', part: { tool: 'shell', state: {
      status: 'completed', input: { command: input }, output: result, metadata: { exit },
    } },
  });
  tracker.observe(event('echo ' + command, output, 0));
  tracker.observe({ type: 'text', part: { text: output } });
  assert.equal(tracker.value, undefined);
  tracker.observe(event(command, output, undefined));
  assert.equal(tracker.value, undefined);
  tracker.observe(event(command, output, 0));
  assert.equal(tracker.value.exitCode, 0);
  tracker.observe(event(command, output + '\n' + output, 0));
  assert.equal(tracker.value, undefined);
});

async function project(client, workspace, overrides) {
  const response = await client.call('project', { panel: client.panel, workspace, overrides,
    action: overrides ? 'save' : 'read' });
  assert.ok(!response.isError, response.content[0].text);
  return response.structuredContent;
}

async function configured(client, workspace, verifier = { command, timeoutSeconds: 15 }) {
  fs.copyFileSync(fixture, path.join(workspace, 'project-check.cjs'));
  return project(client, workspace, { ...projectFields, verifier });
}

test('项目独立保存验收命令并只运行一次，逐项结果可在历史和重连后读取', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  const second = s.newWorkspace();
  const saved = await configured(a, s.workspace);
  assert.equal(saved.saved, true);
  assert.equal(saved.effective.verifier.command, command);
  assert.equal((await project(a, second)).effective.verifier, undefined);
  assert.equal((await project(a, s.workspace, projectFields)).effective.verifier.command, command);
  const unauthorized = await a.call('project', { panel: '6bd63d93-15fd-4b03-b43f-4f533723a748',
    workspace: s.workspace, action: 'save', overrides: { ...projectFields, verifier: null } });
  assert.equal(unauthorized.isError, true);
  const plan = 'probe project-local\n验收：产物数=1';
  const id = ticket(await a.delegate(plan, 'one'));
  const outcome = await a.until(id, 'done');
  assert.equal(outcome.projectVerification.source, 'local');
  assert.equal(outcome.projectVerification.status, 'passed');
  assert.deepEqual(outcome.projectVerification.checks.map((row) => row.label), ['结构', '内容']);
  const b = await s.start();
  assert.equal(ticket(await b.delegate(plan, 'one')), id);
  assert.deepEqual((await b.status(id)).projectVerification, outcome.projectVerification);
  const history = await b.call('history', { panel: b.panel });
  assert.deepEqual(history.structuredContent.items[0].projectVerification, outcome.projectVerification);
  assert.deepEqual(calls(s.workspace, 'verify-calls.jsonl'), [{ cwd: s.workspace, local: true }]);
  assert.equal(calls(s.workspace, 'calls.jsonl').length, 1);
  assert.equal((await project(b, s.workspace, { ...projectFields, verifier: null })).saved, false);
  assert.equal(read(s.file(id, 'task.json')).verifier.command, command);
});

test('仅在命令记录和最终产物哈希匹配时复用，旧版本证据只触发一次本地补查', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  await configured(a, s.workspace);
  for (const [kind, source] of [['reuse', 'reused'], ['stale', 'local']]) {
    const id = ticket(await a.delegate('probe project-' + kind + '\n验收：产物数=1'));
    const outcome = await a.until(id, 'done');
    assert.equal(outcome.projectVerification.source, source);
    assert.equal(outcome.projectVerification.status, 'passed');
    assert.equal(outcome.projectVerification.checks.length, 2);
    assert.equal(outcome.acceptance.status, 'passed');
  }
  assert.deepEqual(calls(s.workspace, 'verify-calls.jsonl').map((call) => call.local), [false, false, true]);
  assert.equal(calls(s.workspace, 'calls.jsonl').length, 2);
});

test('项目检查失败、非零退出、报告损坏和超时不会显示验收通过', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  await configured(a, s.workspace);
  fs.writeFileSync(path.join(s.workspace, 'fail-check'), '');
  const plan = 'probe project-local\n验收：产物数=1';
  let id = ticket(await a.delegate(plan));
  let outcome = await a.until(id, 'failed');
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.projectVerification.exitCode, 0);
  assert.equal(outcome.projectVerification.checks[1].status, 'failed');
  assert.equal(outcome.acceptance.status, 'failed');
  const nativeFailure = "& '" + process.execPath.replaceAll("'", "''") + "' -e 'process.exit(7)'";
  await project(a, s.workspace, { ...projectFields, verifier: { command: nativeFailure, timeoutSeconds: 15 } });
  id = ticket(await a.delegate(plan));
  outcome = await a.until(id, 'failed');
  assert.equal(outcome.projectVerification.exitCode, 7);
  assert.equal(outcome.projectVerification.checks[0].status, 'failed');
  await project(a, s.workspace, { ...projectFields, verifier: { command: "Write-Output '[VERIFY] invalid'", timeoutSeconds: 15 } });
  id = ticket(await a.delegate(plan));
  outcome = await a.until(id, 'unknown');
  assert.match(outcome.projectVerification.message, /无法读取有效/);
  await project(a, s.workspace, { ...projectFields, verifier: { command: 'Start-Sleep -Seconds 60', timeoutSeconds: 1 } });
  id = ticket(await a.delegate(plan));
  outcome = await a.until(id, 'unknown');
  assert.match(outcome.projectVerification.message, /超时/);
  assert.equal(outcome.projectVerification.status, 'unverified');
  assert.equal(calls(s.workspace, 'calls.jsonl').length, 4);
});

test('停止项目验收会结束本地命令，跳过执行中断的任务', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  await project(a, s.workspace, { ...projectFields, verifier: { command: 'Start-Sleep -Seconds 60', timeoutSeconds: 60 } });
  const id = ticket(await a.delegate('probe project-local\n验收：产物数=1'));
  const deadline = Date.now() + 15_000;
  let state;
  do {
    state = await a.status(id);
    if (state.verifying) break;
    await delay(100);
  } while (Date.now() < deadline);
  assert.equal(state.verifying, true);
  assert.equal(state.canStop, true);
  await a.stop(id);
  const outcome = await a.until(id, 'stopped');
  assert.equal(outcome.acceptance, undefined);
  assert.match(outcome.projectVerification.message, /停止/);
  assert.equal(fs.existsSync(s.file(id, 'temp')), false);
  const failed = await a.until(ticket(await a.delegate('error')), 'failed');
  assert.equal(failed.projectVerification, undefined);
  fs.unlinkSync(path.join(s.env.PATH.split(path.delimiter)[0], 'opencode.cmd'));
  const unavailable = await a.until(ticket(await a.delegate('缺少引擎')), 'startup_failed');
  assert.equal(unavailable.projectVerification, undefined);
});
