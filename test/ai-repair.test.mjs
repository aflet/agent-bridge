import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { repairController } from '../src/repair-controller.mjs';
import { aiRepairHeader, aiRepairHeaderEn, repairPreview, repairRequest, repairOutcome } from '../src/ai-repair.mjs';
import { scenario } from './helpers.mjs';

const uuid = /\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/g;
const privateText = 'PRIVATE_fixture_only';
const workspace = 'C:\\' + privateText + '\\project';

function requestId(text) {
  const ids = text.match(uuid);
  assert.equal(ids?.length, 1);
  assert.match(text, /opencode_environment_repair.*requestId/);
  return ids[0];
}

function fixture({ language = 'zh-CN', kind = 'path', failure = '' } = {}) {
  const plan = { kind, label: 'Restore', detail: workspace + '\\bin\\program', internal: privateText };
  const state = { engine: 'dsh', time: 0, checks: 0, actions: [], invalidations: 0,
    issue: undefined, directory: workspace, row: { id: 'cli', status: 'error', message: privateText } };
  const controller = repairController({
    now: () => state.time,
    context: () => ({ engine: state.engine, language, project: { workspace: state.directory }, issue: state.issue }),
    inspect: async ({ engine, project }) => {
      state.checks++;
      if (state.actions.length && failure === 'recheck') throw new Error(privateText);
      return { engine, project, checks: [{ ...state.row }] };
    },
    invalidate() { state.invalidations++; },
    tools: {
      plan: async () => plan,
      async apply(action) {
        state.actions.push(action);
        if (failure === 'apply') throw new Error(privateText);
        if (failure !== 'still-failed') state.row.status = 'ok';
        return { ok: failure !== 'denied', message: privateText };
      },
    },
  });
  async function proposal(panel = 'panel') {
    const report = await controller.check(panel, workspace);
    const row = report.checks[0];
    return { row, args: { panel, workspace, token: row.aiRepair.token, confirm: true } };
  }
  return { ...controller, proposal, plan, state };
}

test('AI 修复仅发送固定中英文分类，排除路径、模型、凭据、指令、原始日志及自检引用', () => {
  const id = randomUUID();
  const raw = workspace + '\n' + id + '\n' + privateText + '/model';
  for (const language of ['zh-CN', 'en']) {
    const scope = { language, engine: 'dsh', project: { workspace, model: raw } };
    for (const [name, status, prefix = '', thirdParty] of [
      ['runtime', 'error'], ['files', 'warning'], ['files', 'error'], ['settings', 'error'],
      ['data', 'error', '可用空间'], ['workspace', 'error', '路径被文件占用'], ['output', 'error'],
      ['shell', 'error'], ['cli', 'warning'], ['cli', 'error', 'opencode acp'], ['cli', 'error', '超时'],
      ['credential', 'error', '', true], ['credential', 'error'],
      ['models', 'warning', 'CLI 暂不可用'], ['models', 'warning', '执行等级'], ['models', 'warning'], ['models', 'error'],
    ]) {
      const item = { id: name, status, thirdParty, title: raw, message: prefix + raw, guide: raw, repair: { token: id } };
      const preview = repairPreview(scope, item);
      assert.ok(preview.startsWith(language === 'en' ? aiRepairHeaderEn : aiRepairHeader));
      assert.match(preview, /DeepSeek Harness/);
      assert.doesNotMatch(preview, /PRIVATE_|requestId|opencode_environment_repair|Environment check needs attention/);
      assert.equal(preview.includes(id), false);
      if (language === 'en') assert.doesNotMatch(preview, /\p{Script=Han}/u);
      if (thirdParty) assert.match(preview, /第三方|third-party/);
      assert.equal(repairRequest(preview), preview);
      const outcome = repairOutcome({ ok: false, message: raw, report: { checks: [item] } }, name, language);
      assert.doesNotMatch(outcome, /PRIVATE_|requestId/);
      assert.equal(outcome.includes(id), false);
    }
    assert.equal(repairPreview(scope, { id: 'cli', status: 'ok' }), '');
    for (const status of ['info', 'warning', 'ok']) {
      assert.equal(repairPreview(scope, { id: 'credential', status, message: raw }), '');
    }
    assert.equal(repairPreview(scope, { id: raw, status: 'error' }), '');
  }
});

test('面板确认后仅授权当前本机方案一次，模型仅见脱敏结论，成功复检一次', async () => {
  for (const [kind, language] of [['path', 'zh-CN'], ['install', 'en']]) {
    const f = fixture({ kind, language });
    const { args, row } = await f.proposal();
    assert.notEqual(row.repair.token, args.token);
    assert.equal(row.aiRepair.detail, row.repair.detail);
    assert.match(row.aiRepair.preview, kind === 'path' ? /恢复已核实的程序路径/ : /install the official CLI/);
    for (const patch of [{ panel: 'other' }, { token: row.repair.token }, { token: randomUUID() },
      { confirm: undefined }, { confirm: false }]) {
      assert.throws(() => f.prepare({ ...args, ...patch }), /失效/);
    }
    await assert.rejects(f.modelRepair(args.token), /失效/);
    await assert.rejects(f.repair(args), /失效/);
    const prepared = f.prepare(args);
    const id = requestId(prepared.text);
    assert.equal(prepared.text, repairRequest(row.aiRepair.preview, id));
    assert.doesNotMatch(JSON.stringify(prepared), /PRIVATE_/);
    assert.ok(![row.repair.token, args.token].includes(id));
    assert.throws(() => f.prepare(args), /失效/);
    await assert.rejects(f.repair({ ...args, token: row.repair.token }), /失效/);
    assert.deepEqual(f.state.actions, []);
    const [first, replay] = await Promise.allSettled([f.modelRepair(id), f.modelRepair(id)]);
    assert.equal(first.status, 'fulfilled');
    assert.match(first.value, language === 'en' ? /selected check passed/ : /该项本地复检通过/);
    assert.doesNotMatch(first.value, /PRIVATE_|token|requestId/);
    assert.equal(replay.status, 'rejected');
    await assert.rejects(f.modelRepair(id), /失效/);
    assert.equal(f.state.actions.length, 1);
    assert.equal(f.state.actions[0], f.plan);
    assert.equal(f.state.checks, 2);
    assert.equal(f.state.invalidations, 1);
  }
});

test('授权绑定有效期、面板、工作区和引擎，重新自检撤销未使用授权', async () => {
  const f = fixture();
  const first = await f.proposal();
  assert.throws(() => f.prepare({ ...first.args, workspace: undefined }), /改变/);
  assert.throws(() => f.prepare(first.args), /失效/);
  const old = await f.proposal();
  f.state.time += 300_001;
  assert.throws(() => f.prepare(old.args), /失效/);
  for (const mode of ['expires', 'engine', 'directory', 'issue', 'revoked']) {
    const current = fixture();
    const { args } = await current.proposal();
    const id = requestId(current.prepare(args).text);
    if (mode === 'expires') current.state.time += 300_001;
    if (mode === 'engine') current.state.engine = 'opencode';
    if (mode === 'directory') current.state.directory += '-other';
    if (mode === 'issue') current.state.issue = { id: 'settings' };
    if (mode === 'revoked') await current.check(args.panel, workspace);
    await assert.rejects(current.modelRepair(id), /改变|失效/);
    assert.deepEqual(current.state.actions, []);
    assert.equal(current.state.invalidations, 0);
  }
});

test('凭据、项目路径和手动修复项仅提供指导，不创建执行授权', async () => {
  for (const id of ['credential', 'workspace', 'cli']) {
    const f = fixture({ kind: 'guide' });
    f.state.row.id = id;
    if (id === 'workspace') f.state.issue = { id };
    const { args, row } = await f.proposal();
    assert.equal(row.repair, undefined);
    assert.equal(row.aiRepair.detail, undefined);
    const result = f.prepare(args);
    assert.deepEqual(result, { text: row.aiRepair.preview });
    assert.doesNotMatch(result.text, /PRIVATE_|opencode_environment_repair|requestId/);
    assert.match(result.text, /只给出简短修复步骤/);
    assert.throws(() => f.prepare(args), /失效/);
    await assert.rejects(f.modelRepair(args.token), /失效/);
    assert.equal(f.state.checks, 1);
    assert.deepEqual(f.state.actions, []);
  }
});

test('AI 修复失败、异常、复检未通过或复检不可用时不重试，不泄露原始错误', async () => {
  for (const failure of ['apply', 'denied', 'still-failed', 'recheck']) {
    const f = fixture({ failure });
    const id = requestId(f.prepare((await f.proposal()).args).text);
    const text = await f.modelRepair(id);
    assert.match(text, failure === 'recheck' ? /未能完成复检/ : /未确认修复成功/);
    assert.doesNotMatch(text, /PRIVATE_|requestId|本地复检通过/);
    await assert.rejects(f.modelRepair(id), /失效/);
    assert.equal(f.state.checks, 2);
    assert.equal(f.state.actions.length, 1);
  }
});

test('隔离 MCP 仅找回模拟 Harness，模型工具只接受授权编号，无安装或真实模型任务',
  { skip: process.platform !== 'win32' && '需要 Windows' }, async (t) => {
    const s = scenario(t);
    const home = path.join(s.data, 'PRIVATE_fixture_only');
    Object.assign(s.env, { USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, ProgramFiles: home });
    const bin = path.join(home, 'npm');
    fs.mkdirSync(bin, { recursive: true });
    const shim = path.join(bin, 'dsh.cmd');
    const log = path.join(home, 'inspections.log');
    fs.writeFileSync(shim, [
      '@echo off', '>>"%APPDATA%\\inspections.log" echo %*',
      'if not "%1"=="--version" exit /b 1', 'echo 0.3.0-rc.2', '',
    ].join('\r\n'));
    const a = await s.start();
    const tools = (await a.client.listTools()).tools;
    const visibility = (name) => tools.find((tool) => tool.name === 'opencode_' + name)._meta.ui.visibility;
    assert.deepEqual(visibility('prepare_ai_repair'), ['app']);
    assert.deepEqual(visibility('environment_repair'), ['model']);
    await a.settings({ language: 'en', engine: 'dsh' });
    const scope = { panel: a.panel, workspace: s.workspace };
    const report = (await a.call('self_check', scope)).structuredContent;
    const cli = report.checks.find((row) => row.id === 'cli');
    // Do not confirm anything other than our temporary path fixture.
    assert.equal(cli.repair.label, 'Restore DeepSeek Harness path');
    assert.ok(cli.repair.detail.includes(shim));
    assert.equal(cli.aiRepair.detail, cli.repair.detail);
    assert.ok(cli.aiRepair.preview.startsWith(aiRepairHeaderEn));
    const prepare = (args) => a.call('prepare_ai_repair', { ...scope, token: cli.aiRepair.token, confirm: true, ...args });
    assert.ok((await prepare({ confirm: false })).isError);
    assert.ok((await prepare({ panel: (await a.call('open_panel'))._meta.opencodePanel })).isError);
    const prepared = await prepare();
    const id = requestId(prepared.structuredContent.text);
    assert.doesNotMatch(JSON.stringify(prepared), /PRIVATE_|中文 项目|dsh\.cmd/);
    assert.ok((await prepare()).isError);
    const apply = (fields) => a.call('environment_repair', { requestId: id, ...fields });
    assert.ok((await apply({ requestId: randomUUID() })).isError);
    assert.ok((await apply({ command: 'unaccepted-field' })).isError);
    assert.equal(fs.existsSync(path.join(s.data, 'repair', 'dsh.json')), false);
    const result = await apply();
    assert.ok(!result.isError);
    assert.match(result.content[0].text, /selected check passed/);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_|中文 项目|dsh\.cmd|requestId|token/);
    assert.equal(result.structuredContent, undefined);
    assert.ok((await apply()).isError);
    assert.deepEqual(fs.readdirSync(path.join(s.data, 'repair')), ['dsh.json']);
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split(/\r?\n/),
      ['--version', '--version', '--version', '--profile acp --dump-config']);
    assert.deepEqual(s.jobs(), []);
    assert.deepEqual(fs.readdirSync(s.workspace), []);
  });
