import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDocument } from 'yaml';
import { scenario } from './helpers.mjs';
import { checkDshCredential } from '../src/dsh-credentials.mjs';

const profile = [
  '- id: agent-default-model',
  '  name: "@deepseek-ai/dsh-agent-default-model"',
  '  config: { provider: deepseek-official, model: example }',
  '- id: credentials',
  '  name: "@deepseek-ai/dsh-credentials-local"',
  '  disabled: true',
  '- id: agent-team',
  '  config: { maxTasks: 10 }',
  '- id: llm-deepseek',
  '  name: "@deepseek-ai/dsh-llm-deepseek-api-key"',
].join('\n');
const hidden = 'private-fixture-not-for-output';
const magpie = [
  profile.replace('deepseek-official, model: example', 'magpie, model: auto/deepseek-v4.1-flash'),
  '- id: llm-pi-ai',
  '  name: "@deepseek-ai/dsh-llm-pi-ai"',
  '  config:',
  '    providers:',
  '      other: { apiKeyEnv: PRIVATE_OTHER_KEY }',
  '      magpie:',
  '        apiKeyEnv: PRIVATE_MAGPIE_KEY',
  '        baseURL: https://PRIVATE.invalid/v1',
  '        models:',
  '          - { id: other, name: PRIVATE }',
  '          - { id: auto/deepseek-v4.1-flash, name: PRIVATE }',
].join('\n');
const windows = { skip: process.platform !== 'win32' && '需要 Windows' };

function setup(t) {
  const s = scenario(t);
  const home = path.join(s.data, 'Harness 主目录');
  fs.mkdirSync(home);
  s.env.DSH_HOME = home;
  const local = path.join(s.workspace, '.env');
  const global = path.join(home, '.env');
  const inspect = async (source = profile, project = true) => {
    const result = await checkDshCredential(parseDocument(source, { logLevel: 'silent' }),
      { workspace: project ? s.workspace : undefined, env: s.env });
    assert.doesNotMatch(JSON.stringify(result), /private-fixture|PRIVATE|\.env/);
    return result;
  };
  return { s, home, local, global, inspect };
}

test('官方 ACP 仅检查本机是否配置，遵守启动环境、工作区、Harness 主目录的优先级', async (t) => {
  const { s, local, global, inspect } = setup(t);
  assert.match((await inspect()).message, /MISSING_CREDENTIAL.*DEEPSEEK_API_KEY/);
  fs.writeFileSync(local, '# DEEPSEEK_API_KEY=ignored\nOTHER=' + hidden);
  assert.equal((await inspect()).status, 'error');
  fs.writeFileSync(global, 'DEEPSEEK_API_KEY="' + hidden + '"');
  assert.equal((await inspect()).status, 'ok');
  fs.writeFileSync(local, 'DEEPSEEK_API_KEY=  # blank');
  assert.match((await inspect()).message, /为空/);
  assert.equal((await inspect(profile, false)).status, 'ok');
  s.env.DEEPSEEK_API_KEY = hidden;
  assert.equal((await inspect()).status, 'ok');
  s.env.DEEPSEEK_API_KEY = '  ';
  fs.writeFileSync(local, 'export DEEPSEEK_API_KEY="' + hidden + '"\n');
  assert.match((await inspect()).message, /为空/);
  delete s.env.DEEPSEEK_API_KEY;
  fs.unlinkSync(global);
  assert.equal((await inspect()).status, 'ok');
  assert.equal((await inspect(profile, false)).status, 'error');
  if (process.platform === 'win32') {
    fs.writeFileSync(local, 'deepseek_api_key=' + hidden);
    assert.equal((await inspect()).status, 'ok');
  }
});

test('只把已识别且启用的 Harness 凭据管理服务列为提示，不推断凭据有效性', async (t) => {
  const { s, inspect } = setup(t);
  for (const source of [profile, magpie]) {
    for (const flag of ['', '  disabled: false']) {
      const managed = source.replace('  disabled: true', flag);
      const result = await inspect(managed);
      assert.equal(result.status, 'info');
      assert.match(result.message, /已检测到 Harness 凭据管理服务.*无法在本机确认凭据有效性.*无需处理/);
      assert.doesNotMatch(result.message, /MISSING_CREDENTIAL|已配置|DEEPSEEK_API_KEY/);
    }
  }
  s.env.PRIVATE_MAGPIE_KEY = hidden;
  assert.equal((await inspect(magpie.replace('disabled: true', 'disabled: false'))).status, 'info');
});

test('自定义路由、动态或不明配置不误判缺失，不返回原文', async (t) => {
  const { s, local, global, inspect } = setup(t);
  s.env.DEEPSEEK_API_KEY = hidden;
  for (const text of [
    'PRIVATE [invalid', '[]', profile.replace('deepseek-official', 'PRIVATE-provider'),
    profile.replace('disabled: true', 'disabled: !!js ctx.PRIVATE'),
    profile.replace('disabled: true', 'disabled: false').replace('dsh-credentials-local', 'custom-store'),
    profile + '\n- id: credentials\n  name: "@deepseek-ai/dsh-credentials-local"',
    profile.replace('credentials\n', 'other-store\n'),
    profile.replace('deepseek-official', '!!js ctx.PRIVATE'),
    profile.replace('llm-deepseek-api-key', 'custom-api-key'),
    profile + '\n  config: { apiKeyEnv: PRIVATE_KEY }',
    profile + '\n  config: { apiKeyEnv: !!js ctx.PRIVATE }',
    profile + '\n- id: agent-default-model\n  config: {}',
  ]) assert.equal((await inspect(text)).status, 'warning');
  delete s.env.DEEPSEEK_API_KEY;
  fs.writeFileSync(global, 'DEEPSEEK_API_KEY=' + hidden);
  fs.mkdirSync(local);
  assert.equal((await inspect()).status, 'warning');
});

test('Magpie 使用所选供应商的凭据引用与模型，区分空值、缺失和已配置，不返回配置原文', async (t) => {
  const { s, global, local, inspect } = setup(t);
  s.env.DEEPSEEK_API_KEY = hidden;
  s.env.PRIVATE_OTHER_KEY = hidden;
  const missing = await inspect(magpie);
  assert.equal(missing.status, 'error');
  assert.equal(missing.thirdParty, true);
  assert.match(missing.message, /magpie\/auto\/deepseek-v4\.1-flash.*MISSING_CREDENTIAL/);
  assert.doesNotMatch(missing.message, /DEEPSEEK_API_KEY/);
  fs.writeFileSync(global, 'PRIVATE_MAGPIE_KEY=' + hidden);
  for (const project of [true, false]) {
    const hit = await inspect(magpie, project);
    assert.equal(hit.status, 'ok');
    assert.match(hit.message, /magpie\/auto\/deepseek-v4\.1-flash.*已配置.*未验证/);
    assert.doesNotMatch(hit.message, /DEEPSEEK_API_KEY/);
  }
  fs.writeFileSync(local, 'PRIVATE_MAGPIE_KEY=""\n');
  assert.match((await inspect(magpie)).message, /为空/);
  assert.equal((await inspect(magpie, false)).status, 'ok');
  s.env.PRIVATE_MAGPIE_KEY = hidden;
  assert.equal((await inspect(magpie)).status, 'ok');
  s.env.PRIVATE_MAGPIE_KEY = ' ';
  assert.match((await inspect(magpie)).message, /为空/);
});

test('pi-ai 支持其他供应商、内置模型目录与叠加的独立路由，按有效定义检查', async (t) => {
  const { s, inspect } = setup(t);
  const gateway = magpie.replaceAll('magpie', 'team-gateway');
  const catalog = gateway.slice(0, gateway.indexOf('        models:'));
  const overlay = [
    '- id: custom',
    '  name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
    '  config: { provider: team-gateway, apiKeyEnv: PRIVATE_CUSTOM_KEY }',
  ].join('\n');
  s.env.PRIVATE_MAGPIE_KEY = hidden;
  for (const setup of [gateway, catalog, overlay + '\n' + gateway]) {
    const result = await inspect(setup);
    assert.equal(result.status, 'ok');
    assert.match(result.message, /team-gateway\/auto\/deepseek-v4\.1-flash/);
  }
  const override = gateway + '\n' + overlay;
  assert.equal((await inspect(override)).status, 'error');
  assert.equal((await inspect(override + '\n  disabled: true')).status, 'ok');
  s.env.PRIVATE_CUSTOM_KEY = hidden;
  assert.equal((await inspect(override)).status, 'ok');
  const standalone = gateway.slice(0, gateway.lastIndexOf('\n  config:')) + '\n' + overlay;
  assert.equal((await inspect(standalone)).status, 'ok');
});

test('第三方配置无法可靠判断时只提示，托管登录、原生认证、无匹配模型及动态字段不会被拦截', async (t) => {
  const { inspect } = setup(t);
  for (const source of [
    magpie.replace('llm-pi-ai\n', 'llm-pi-ai\n  disabled: true\n'),
    magpie.replace('llm-pi-ai"', 'unknown-adapter"'),
    magpie.replace('apiKeyEnv: PRIVATE_MAGPIE_KEY', 'headers: { Authorization: PRIVATE }'),
    magpie.replace('PRIVATE_MAGPIE_KEY', '!!js ctx.PRIVATE'),
    magpie.replace('PRIVATE_MAGPIE_KEY', 'invalid ref'),
    magpie.replace('id: auto/deepseek-v4.1-flash', 'id: unrelated'),
    magpie.replaceAll('magpie', 'PRIVATE-provider'),
    magpie.replaceAll('auto/deepseek-v4.1-flash', 'sk-PRIVATE'),
    magpie.replaceAll('auto/deepseek-v4.1-flash', 'https://PRIVATE.invalid'),
    magpie.replace('model: auto/deepseek-v4.1-flash', 'model: !!js ctx.PRIVATE'),
  ]) {
    const result = await inspect(source);
    assert.equal(result.status, 'warning');
    assert.doesNotMatch(result.message, /MISSING_CREDENTIAL|DEEPSEEK_API_KEY/);
  }
});

async function checkedHarness(t, source) {
  const { s, local, global } = setup(t);
  const log = path.join(s.data, 'probe-count');
  const bin = s.env.PATH.split(path.delimiter)[0];
  const script = fileURLToPath(new URL('./fixtures/dsh-adapter.mjs', import.meta.url));
  fs.writeFileSync(path.join(bin, 'dsh.cmd'), '@echo off\r\n"' + process.execPath + '" "' + script + '" %*\r\nexit /b %ERRORLEVEL%\r\n');
  Object.assign(s.env, { DSH_FIXTURE_PROFILE: source, DSH_FIXTURE_COUNT: log });
  const a = await s.start();
  await a.settings({ enabled: true, engine: 'dsh', dshTeam: false, dshEffort: 'max', model: 'fake/a#high' });
  const check = async (workspace) => {
    const response = await a.call('self_check', { panel: a.panel, workspace });
    assert.ok(!response.isError);
    assert.doesNotMatch(JSON.stringify(response), /private-fixture|PRIVATE/);
    const { checks } = response.structuredContent;
    assert.equal(checks.find((row) => row.id === 'cli').status, 'ok');
    return checks.find((row) => row.id === 'credential');
  };
  return { s, a, check, log, local, global };
}

test('Magpie 托管凭据的全局和项目自检提供说明，不生成授权或 AI 请求', windows, async (t) => {
  const { s, a, check, log } = await checkedHarness(t, magpie.replace('disabled: true', 'disabled: false'));
  await a.settings({ dshModel: 'magpie/auto/deepseek-v4.1-flash' });
  for (const workspace of [undefined, s.workspace]) {
    const row = await check(workspace);
    assert.equal(row.status, 'info');
    assert.match(row.message, /magpie\/auto\/deepseek-v4\.1-flash.*无需处理/);
    assert.match(row.guide, /不读取托管密钥/);
    assert.equal(row.repair, undefined);
    assert.equal(row.aiRepair, undefined);
  }
  assert.deepEqual(s.jobs(), []);
  assert.equal(fs.readFileSync(log, 'utf8'), 'inspect\ninspect\n');
});

test('Magpie 接入后自检识别实际模型及凭据，缺失时按第三方接口提示，不提交模型任务', windows, async (t) => {
  const { s, check, log, global } = await checkedHarness(t, magpie);
  const issue = await check();
  assert.equal(issue.status, 'error');
  assert.equal(issue.thirdParty, true);
  assert.match(issue.aiRepair.preview, /第三方供应商的凭据缺失或为空/);
  assert.equal(issue.aiRepair.detail, undefined);
  assert.doesNotMatch(issue.guide + issue.message, /DEEPSEEK_API_KEY|官方接口/);
  fs.writeFileSync(global, 'PRIVATE_MAGPIE_KEY=' + hidden);
  for (const workspace of [undefined, s.workspace]) {
    const result = await check(workspace);
    assert.equal(result.status, 'ok');
    assert.match(result.message, /magpie\/auto\/deepseek-v4\.1-flash.*未验证/);
    assert.equal(result.repair, undefined);
  }
  assert.deepEqual(s.jobs(), []);
  assert.equal(fs.readFileSync(log, 'utf8'), 'inspect\ninspect\ninspect\n');
});

test('配置缺失时自检和实际委托都明确拦截，零次执行，不影响原配置，修复后重新检查', windows, async (t) => {
  const { s, a, check, log, local } = await checkedHarness(t, profile);
  const credential = await check(s.workspace);
  assert.equal(credential.status, 'error');
  assert.equal(credential.repair, undefined);
  assert.match(credential.message, /MISSING_CREDENTIAL.*DEEPSEEK_API_KEY/);
  assert.deepEqual(s.jobs(), []);
  const receipt = await a.call('execute_plan', { workspace: s.workspace, requestId: randomUUID(),
    plan: { goal: '生成文件', steps: ['按计划执行'] } });
  const { ticket } = receipt.structuredContent;
  const result = await a.call('await_result', { ticket });
  assert.equal(result.structuredContent.status, 'startup_failed');
  assert.equal(result.structuredContent.exitCode, null);
  assert.match(result.structuredContent.problem, /MISSING_CREDENTIAL/);
  const card = await a.status(ticket);
  assert.match(card.problem, /DEEPSEEK_API_KEY/);
  assert.equal(card.retryEngine, 'opencode');
  assert.equal(fs.existsSync(s.file(ticket, 'opencode.log')), false);
  assert.equal(fs.existsSync(s.file(ticket, 'temp')), false);
  assert.deepEqual(fs.readdirSync(s.workspace), []);
  assert.equal(fs.readFileSync(log, 'utf8'), 'inspect\ninspect\n');
  fs.writeFileSync(local, 'DEEPSEEK_API_KEY=' + hidden);
  assert.equal((await check(s.workspace)).status, 'ok');
  assert.equal((await check()).status, 'error');
  assert.equal((await a.settings()).structuredContent.engine, 'dsh');
  assert.deepEqual(s.jobs(), [ticket]);
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /run/);
});
