import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { parse } from 'yaml';
import { plugin, project, packaged, read } from './helpers.mjs';

test('源码与安装包保留项目许可和打包依赖的许可原文', () => {
  const license = fs.readFileSync(path.join(plugin, 'LICENSE'), 'utf8');
  assert.match(license, /^MIT License/);
  assert.equal(read(path.join(project, 'package.json')).license, 'MIT');
  const notices = fs.readFileSync(path.join(plugin, 'THIRD_PARTY_NOTICES.txt'), 'utf8');
  for (const [name, version] of Object.entries(read(path.join(project, 'package.json')).dependencies)) {
    assert.ok(notices.includes(name + '@' + version + '\n'), name);
  }
  assert.match(notices, /Apache License/);
  assert.match(notices, /Permission is hereby granted/);
  assert.doesNotMatch(notices, /\b[A-Za-z]:[\\/]|node_modules\//);
});

test('插件信息、推荐指令和组件摘要为英文，概览保留中文介绍和英文上手说明', () => {
  function english(text, field) {
    assert.match(text, /[a-z]/i, field);
    assert.doesNotMatch(text, /\p{Script=Han}/u, field);
  }

  const manifest = read(path.join(plugin, 'plugin.json'));
  english(manifest.description, 'plugin.json description');
  assert.match(manifest.description, /Antigravity/);
  assert.match(manifest.description, /OpenCode/);
  assert.match(manifest.description, /DeepSeek Harness/);
  assert.equal(manifest.suggestedPrompts.length, 2);
  for (const [index, prompt] of manifest.suggestedPrompts.entries()) {
    assert.match(prompt, /^\/opencode-execute\s+/);
    english(prompt.slice('/opencode-execute'.length), 'suggestedPrompts[' + index + ']');
  }

  const overview = fs.readFileSync(path.join(project, 'docs/plugin-overview.md'), 'utf8');
  if (packaged) assert.equal(fs.readFileSync(path.join(plugin, 'README.md'), 'utf8'), overview);
  const intro = overview.split('### Quick start')[0];
  assert.match(intro, /Antigravity.*规划.*审查.*OpenCode.*DeepSeek Harness.*原会话/);
  assert.match(intro, /Antigravity plans and reviews/);
  assert.match(overview, /\[中文指南\]\(https:\/\/github\.com\/aflet\/antigravity-agent-bridge\//);
  assert.match(overview, /Quick start[\s\S]+User guide/);
  assert.match(overview, /check for updates/i);
  assert.match(overview, /OpenCode/);
  assert.match(overview, /DeepSeek Harness/);
  assert.doesNotMatch(overview, /opencode_(?:execute|await|delegate)/);

  for (const file of ['skills/opencode-execute/SKILL.md', 'skills/bridge-session/SKILL.md', 'rules/opencode-delegation.md']) {
    const text = fs.readFileSync(path.join(plugin, file), 'utf8');
    const header = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    assert.ok(header, file);
    english(parse(header[1]).description, file + ' description');
  }
});

test('插件、依赖锁、文档、服务与卡片版本一致，入口配置完整', () => {
  const { version } = read(path.join(project, 'package.json'));
  const lock = read(path.join(project, 'package-lock.json'));
  assert.equal(lock.version, version);
  assert.equal(lock.packages[''].version, version);
  const manifest = read(path.join(plugin, 'plugin.json'));
  assert.equal(manifest.version, version);
  assert.equal(manifest.name, 'opencode-executor');
  assert.equal(manifest.displayName, 'Agent Bridge');
  const card = fs.readFileSync(path.join(plugin, 'bundle/card.html'), 'utf8');
  assert.match(card, /<title>Agent Bridge<\/title>/);
  assert.match(card, /<h1>[^]*?<span>Agent Bridge<\/span>[^]*?<\/h1>/);
  for (const file of ['dsh.mjs', 'test-writes.mjs', 'index.js']) {
    assert.ok(fs.statSync(path.join(plugin, 'skills/opencode-execute/guard', file)).isFile());
  }
  assert.equal(manifest.logo, 'assets/logo.svg');
  const logo = fs.readFileSync(path.join(plugin, manifest.logo), 'utf8');
  assert.match(logo, /<svg[^>]*viewBox="0 0 64 64"/);
  assert.doesNotMatch(logo, /<script|<image|href=/i);
  const doc = fs.readFileSync(path.join(plugin, 'Agent Bridge 安装与使用.md'), 'utf8');
  assert.ok(doc.includes('当前版本 **' + version + '**'));
  assert.ok(doc.includes('## 版本记录\n\n- **' + version + '**') ||
            doc.includes('## 版本记录\r\n\r\n- **' + version + '**'));
  const overview = fs.readFileSync(path.join(project, 'docs/plugin-overview.md'), 'utf8');
  assert.ok(overview.length < 1200 && overview.length < doc.length / 3);
  assert.ok(overview.startsWith('## Agent Bridge v' + version + '\n') ||
            overview.startsWith('## Agent Bridge v' + version + '\r\n'));
  assert.equal(manifest.author.name, 'aflet');
  assert.equal(manifest.license, 'MIT');
  assert.equal(manifest.repository, 'https://github.com/aflet/antigravity-agent-bridge');
  assert.ok(card.includes(version));
  assert.ok(fs.readFileSync(path.join(plugin, 'bundle/server.mjs'), 'utf8').includes(version));
  const { runner } = read(path.join(plugin, 'mcp_config.json')).mcpServers;
  assert.ok(runner.args[0].endsWith('/bundle/server.mjs'));
  assert.deepEqual(runner.tools.opencode_execute_plan, { eager: true, background: 'off' });
  assert.deepEqual(runner.tools.opencode_session_config, { eager: true, background: 'off' });
  assert.deepEqual(runner.tools.opencode_await_result, { eager: true, background: 'always' });
  assert.equal(runner.env.OPENCODE_CONVERSATION_CARDS, '1');
  assert.deepEqual(runner.disabledTools, ['opencode_delegate']);
  assert.equal(runner.timeoutSeconds, -1);
  const hook = read(path.join(plugin, 'hooks.json'))['opencode-default-routing'].PreToolUse[0];
  assert.match('mcp_codex-executor_codex-executor_codex_execution_route', new RegExp(hook.matcher));
  assert.match('call_mcp_tool', new RegExp(hook.matcher));
  assert.equal(hook.hooks[0].command, 'node ./scripts/default-routing.mjs');
  const delivery = read(path.join(plugin, 'hooks.json'))['opencode-file-delivery'];
  assert.equal(delivery.PreInvocation[0].command, 'node ./bundle/file-delivery-hook.mjs');
  assert.equal(delivery.SessionStart[0].command, 'node ./bundle/file-delivery-hook.mjs');
  assert.equal(delivery.SessionStart[0].timeout, 10);
  assert.equal(delivery.Stop, undefined);
  assert.match('mcp_opencode-executor_runner_opencode_execute_plan', new RegExp(delivery.PreToolUse[0].matcher));
  assert.match('mcp_opencode-executor_runner_opencode_session_config', new RegExp(delivery.PreToolUse[0].matcher));
  assert.match('mcp_opencode-executor_runner_opencode_open_panel', new RegExp(delivery.PreToolUse[0].matcher));
  assert.match('call_mcp_tool', new RegExp(delivery.PreToolUse[0].matcher));
  assert.equal(delivery.PreToolUse[0].hooks[0].command, 'node ./bundle/file-delivery-hook.mjs');
  if (packaged) assert.ok(fs.statSync(path.join(plugin, 'bundle/file-delivery-hook.mjs')).size > 0);
});
