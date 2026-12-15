import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { plugin, project, packaged, scenario } from './helpers.mjs';
import { translations } from '../src/interface-text.mjs';
import { setLanguage } from '../src/i18n.mjs';
import { notice } from '../src/notice-view.mjs';

test('只切换插件提示，保留用户文件名、未知消息和诊断编号', () => {
  const missing = 'MISSING_CREDENTIAL · DeepSeek 官方接口缺少 DEEPSEEK_API_KEY。请在本机配置后重启宿主再重试，或改用已配置的执行引擎。';
  assert.equal(notice(missing), missing);
  setLanguage('en');
  try {
    assert.match(notice(missing), /^MISSING_CREDENTIAL · Missing DEEPSEEK_API_KEY/);
    assert.equal(notice('未找到交付文件 文档.pdf'), 'Output not found · 文档.pdf');
    assert.equal(notice('任务原文'), '任务原文');
  } finally { setLanguage('zh-CN'); }
});

test('面板所有中文静态文本和无障碍标签均有英译，语言名始终可辨识', () => {
  const html = fs.readFileSync(path.join(project, 'src/card.html'), 'utf8');
  const card = fs.readFileSync(path.join(plugin, packaged ? 'bundle' : 'src', 'card.html'), 'utf8');
  assert.match(card, /id="ui-language"/);
  assert.match(card, /语言 \/ Language/);
  const labels = [...html.matchAll(/>([^<>]*)<|(?:placeholder|title|aria-label)="([^"]*)"/gu)]
    .map((m) => (m[1] ?? m[2]).trim()).filter((s) => /\p{Script=Han}/u.test(s));
  assert.ok(labels.length > 70);
  for (const label of labels) {
    if (['语言 / Language', '简体中文'].includes(label)) continue;
    assert.ok(translations.has(label), label);
    assert.doesNotMatch(translations.get(label), /\p{Script=Han}/u, label);
  }
});

test('语言只存于本机，跨面板和进程保留，不触发任务，不覆盖引擎选择或目录', async (t) => {
  const s = scenario(t);
  const a = await s.start();
  const file = path.join(s.data, 'language.json');
  const config = { enabled: true, engine: 'dsh', model: 'fake/a#high', dshTeam: false, dshEffort: 'max', outputDirectory: '输出' };
  const before = (await a.settings(config)).structuredContent;
  assert.equal(before.language, 'zh-CN');
  assert.equal(fs.existsSync(file), false);
  assert.equal((await a.settings({ language: 'fr' })).isError, true);
  assert.equal((await a.settings({ panel: randomUUID(), language: 'en' })).isError, true);
  assert.equal(fs.existsSync(file), false);
  const expected = { ...before, language: 'en' };
  assert.deepEqual((await a.settings({ language: 'en' })).structuredContent, expected);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { language: 'en' });
  const b = await s.start();
  assert.deepEqual((await b.settings()).structuredContent, expected);
  assert.equal((await b.call('open_panel'))._meta.uiLanguage, 'en');
  const status = await b.status(randomUUID());
  assert.equal(status.language, 'en');
  assert.match(status.problem, /task record/);
  const check = async () => (await b.call('self_check', { panel: b.panel, workspace: '不存在' })).structuredContent.checks[0];
  assert.equal((await check()).title, 'Working directory');
  assert.equal((await a.settings({ language: 'zh-CN' })).structuredContent.language, 'zh-CN');
  assert.equal((await check()).title, '项目工作目录');
  assert.deepEqual((await b.settings()).structuredContent, before);
  for (const bad of ['{', 'null', '{"language":"invalid"}']) {
    fs.writeFileSync(file, bad);
    assert.deepEqual((await b.settings()).structuredContent, before);
    assert.equal(fs.readFileSync(file, 'utf8'), bad);
  }
  assert.deepEqual(s.jobs(), []);
  assert.deepEqual(fs.readdirSync(s.workspace), []);
});
