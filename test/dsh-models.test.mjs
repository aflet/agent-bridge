import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseDocument } from 'yaml';
import { dshCatalog, isDshModel } from '../src/dsh-models.mjs';

const adapter = '@deepseek-ai/dsh-llm-pi-ai';
const selection = { id: 'agent-default-model', config: { provider: 'magpie', model: 'auto/deepseek-v4.1-flash' } };
const official = { id: 'llm-deepseek', name: '@deepseek-ai/dsh-llm-deepseek-api-key' };
const profile = (...rows) => parseDocument(JSON.stringify(rows), { logLevel: 'silent' });

test('Harness 模型 ID 必须含供应商，保留多段路由和模型版本，拒绝表达式和可疑内容', () => {
  for (const value of ['deepseek-official/deepseek-flash', 'magpie/auto/deepseek-v4.1-flash', 'custom/a/b/c:latest']) {
    assert.ok(isDshModel(value), value);
  }
  for (const value of [null, undefined, 1, {}, '', '/', '/model', 'provider', 'provider/', 'provider//model',
    'p/m\n', 'p/m#max', 'p/m x', 'p/a/../b', 'p/!!js', 'p/https://bad', 'p/' + 'x'.repeat(101),
    'p/sk-fixture', 'p/ghp_token', 'p/Auth/key', 'p/%TEMP%', 'p/$MODEL']) {
    assert.equal(isDshModel(value), false);
  }
});

test('列出所有有效 pi-ai 路由，过滤非模型字段、动态表达式和敏感名称，独立路由按配置顺序覆盖', async () => {
  const source = { name: adapter, config: { providers: {
    magpie: { apiKeyEnv: 'PRIVATE_KEY', baseURL: 'https://PRIVATE.invalid', models: [
      { id: selection.config.model, name: 'DeepSeek V4.1 Flash — workbuddy · 路由 (1)' },
      { id: 'auto/fast', name: 'PRIVATE' }, { id: 'auto/fast', name: 'duplicate' }, { id: 'sk-PRIVATE' },
      { id: 'https://PRIVATE.invalid' }, { id: 'auto/other', name: 'https://PRIVATE.invalid' },
    ] },
    remote: { models: [{ id: 'old' }] }, hidden: { apiKeyEnv: 'PRIVATE_KEY' },
    'bad/route': { models: [{ id: 'wrong' }] },
  } } };
  const overlay = { name: adapter + '/provider', config: { provider: 'remote', models: [{ id: 'new', name: 'Remote' }] } };
  const result = await dshCatalog(profile(selection, source, overlay));
  assert.deepEqual(result, {
    models: ['magpie/auto/deepseek-v4.1-flash', 'magpie/auto/fast', 'magpie/auto/other', 'remote/new'],
    names: { 'magpie/auto/deepseek-v4.1-flash': 'DeepSeek V4.1 Flash — workbuddy · 路由 (1)', 'remote/new': 'Remote' },
    defaultModel: 'magpie/auto/deepseek-v4.1-flash',
  });
  for (const rows of [[overlay, source], [source, { ...overlay, disabled: true }]]) {
    const catalog = await dshCatalog(profile(selection, ...rows));
    assert.ok(catalog.models.includes('remote/old'));
    assert.ok(!catalog.models.includes('remote/new'));
  }
  assert.deepEqual((await dshCatalog(profile(selection, { ...source, disabled: true }, overlay))).models, []);
  const dynamic = parseDocument('- name: "' + adapter + '"\n  config:\n    providers:\n      demo:\n' +
    '        models: [{ id: !!js ctx.PRIVATE }, { id: demo, name: !!js ctx.PRIVATE }]', { logLevel: 'silent' });
  assert.deepEqual(await dshCatalog(dynamic), { models: ['demo/demo'], names: {}, defaultModel: '' });
  await assert.rejects(dshCatalog(null), /headless/);
});

test('不猜测目录，支持实际配置的默认模型，显式空目录不能复活已撤销的选择', async () => {
  const route = (options) => ({ name: adapter, config: { providers: { magpie: options } } });
  const fallback = await dshCatalog(profile(selection, route({})));
  assert.deepEqual(fallback.models, ['magpie/auto/deepseek-v4.1-flash']);
  assert.equal(fallback.defaultModel, fallback.models[0]);
  for (const rows of [[selection], [selection, route({ models: [] })], [selection, route({ models: null })],
    [official], [{ name: '@deepseek-ai/dsh-llm-deepseek-account' }]]) {
    assert.deepEqual(await dshCatalog(profile(...rows)), { models: [], names: {}, defaultModel: '' });
  }
});

test('官方 API 按本机已核对的适配器版本列出默认目录，显式配置优先，未知版本和自定义端点不猜测', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-catalog-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const nested of [true, false]) {
    const location = path.join(root, nested ? 'npm' : 'local');
    const cli = path.join(location, nested ? '' : 'bin', 'dsh.cmd');
    const adapter = path.join(location, 'node_modules', ...(nested ? ['@deepseek-ai', 'dsh', 'node_modules'] : []),
      '@deepseek-ai', 'dsh-llm-deepseek');
    fs.mkdirSync(adapter, { recursive: true });
    const version = (v) => fs.writeFileSync(path.join(adapter, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-llm-deepseek', version: v,
    }));
    version('0.3.0-rc.2');
    const catalog = (config) => dshCatalog(profile({ ...official, config }), cli);
    const result = await catalog();
    assert.deepEqual(result.models, ['deepseek-official/deepseek-flash', 'deepseek-official/deepseek-v4-pro']);
    assert.equal(result.names[result.models[0]], 'DeepSeek-V4.1-Flash');
    assert.deepEqual((await catalog({ models: [{ id: 'custom' }] })).models, ['deepseek-official/custom']);
    assert.deepEqual((await catalog({ models: [] })).models, []);
    assert.deepEqual((await catalog({ baseURL: 'https://example.org' })).models, []);
    assert.deepEqual((await dshCatalog(profile({ ...official, disabled: true }), cli)).models, []);
    version('unknown');
    assert.deepEqual((await catalog()).models, []);
  }
});
