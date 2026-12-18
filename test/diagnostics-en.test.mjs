import assert from 'node:assert/strict';
import test from 'node:test';
import { englishRepairMessage, englishReport } from '../src/diagnostics-en.mjs';
import { dshMissingCredential } from '../src/dsh-errors.mjs';
import { describeHarness } from '../src/engines.mjs';

const chinese = /\p{Script=Han}/u;
const workspace = 'D:\\测试 · 目录\\版本 1';
const model = 'magpie/auto/deepseek-v4.1-flash';
const failure = (id, message, extra) => ({ id, message, guide: '解决步骤', status: 'error', ...extra });
const localize = (item, scope) => englishReport({ checks: [item], ...scope }).checks[0];

test('English reports retain scope, user paths, model IDs, version and Harness options', () => {
  const report = { project: { workspace }, engine: 'dsh', checkedAt: 1, pluginVersion: '4.2.2', checks: [
    { id: 'runtime', title: '运行环境', message: 'Windows · Node.js v24.22.3' },
    { id: 'files', title: '插件文件', message: '运行版本 v4.2.2 · ' + workspace },
    { id: 'data', message: '临时文件读写和清理正常。' },
    { id: 'workspace', message: workspace + ' 读写正常。' },
    { id: 'output', message: workspace + '\\产物 尚未创建。上级目录 ' + workspace + ' 可写。' },
    { id: 'shell', message: '版本 5.1.26100.1' },
    { id: 'cli', title: 'DeepSeek Harness CLI', message: '版本 0.3.0-rc.2。配置为 ' +
      describeHarness({ dshEffort: 'max', dshTeam: false }) + '。未验证模型连接。' },
    { id: 'credential', message: model + ' · 已配置 当前供应商凭据。未验证密钥有效性或模型连接。' },
  ].map((item) => ({ status: 'ok', ...item })) };
  const original = structuredClone(report);
  const result = englishReport(report);
  assert.deepEqual(report, original);
  assert.deepEqual({ ...result, checks: [] }, { ...report, checks: [] });
  assert.deepEqual(result.checks.map((item) => item.id), report.checks.map((item) => item.id));
  for (const row of result.checks) {
    assert.equal(row.status, 'ok');
    assert.ok(row.title);
    assert.doesNotMatch(row.title + row.message.replaceAll(workspace, '').replace('产物', ''), chinese);
  }
  assert.match(result.checks[4].message, /产物.*parent/);
  assert.match(result.checks[6].message, /0\.3\.0-rc\.2.*Max.*Team off.*not tested/);
  assert.ok(result.checks[7].message.includes(model));
  assert.match(result.checks[7].message, /Provider credentials.*not been tested/);
});

test('English credential guidance distinguishes managed providers, Magpie and the official API', () => {
  for (const official of [true, false]) {
    const prefix = official ? 'deepseek-official/deepseek-chat' : model;
    for (const message of [dshMissingCredential(official), 'MISSING_CREDENTIAL · ' +
        (official ? 'DEEPSEEK_API_KEY' : '当前供应商凭据') + ' 为空。请移除或替换空值，避免覆盖其他配置。']) {
      const issue = failure('credential', prefix + ' · ' + message, { thirdParty: !official });
      const row = localize(issue);
      assert.ok(row.message.startsWith(prefix));
      assert.match(row.message, /MISSING_CREDENTIAL.*(missing|blank)/);
      assert.equal(row.guide.includes('DEEPSEEK_API_KEY'), official);
      assert.equal(row.guide.includes('Magpie'), !official);
      assert.match(row.guide, /project-only.*Never paste/);
      assert.doesNotMatch(localize(issue, { project: { workspace } }).guide, /project-only/);
      assert.doesNotMatch(row.message + row.guide, chinese);
    }
  }
  const row = localize(failure('credential', model + ' · 当前配置可能使用托管凭据，无法在本机确认凭据。', { status: 'warning' }));
  assert.match(row.message, /managed credentials/);
  assert.match(row.guide, /does not block/);
  assert.doesNotMatch(row.message + row.guide, /MISSING_CREDENTIAL|DEEPSEEK_API_KEY/);
  const info = localize(failure('credential', model + ' · 已检测到 Harness 凭据管理服务。', { status: 'info' }));
  assert.equal(info.status, 'info');
  assert.ok(info.message.startsWith(model));
  assert.match(info.message, /credential management detected.*cannot be verified.*no action is needed/);
  assert.match(info.guide, /without reading stored keys/);
  assert.doesNotMatch(info.message + info.guide, /[\p{Script=Han}]|MISSING_CREDENTIAL|DEEPSEEK_API_KEY/u);
});

test('OpenCode catalog messages keep the exact display name, selection and variant', () => {
  const display = '演示模型 · ' + model + '#max';
  const entry = localize({ id: 'models', status: 'ok', message: '已列出 2 个模型。包含当前选择 ' + display + '。未验证模型连接。' });
  assert.ok(entry.message.includes(display));
  assert.match(entry.message, /2 models listed.*not tested/);
  const missing = localize(failure('models', '当前模型 ' + model + ' 未在列表中。', { navigate: 'models' }));
  assert.ok(missing.message.includes(model));
  assert.equal(missing.navigate, 'models');
  assert.match(missing.guide, /opencode models/);
  const level = localize(failure('models', display + ' 未列出已选执行等级 max。'));
  assert.ok(level.message.startsWith(display));
  assert.match(level.message, /effort level max/);
  assert.match(localize({ id: 'models', message: '已列出 1 个模型。跟随 OpenCode 默认设置。未验证模型连接。' }).message, /1 model listed.*default/);
});

test('Local and AI repair descriptions agree, leaving approvals, preview and links untouched', () => {
  for (const [label, detail, expected] of [
    ['恢复 Windows PowerShell 路径', '找到 Windows PowerShell 5.1（' + workspace +
      '\\powershell.exe）。仅为本插件和子进程恢复路径，不修改系统 PATH。', 'Restore Windows PowerShell path'],
    ['安装 DeepSeek Harness CLI', '通过 npm 从官方仓库下载 @deepseek-ai/dsh@0.3.0-rc.2 及依赖，安装到插件数据目录 ' + workspace +
      '。首次下载可能需要数分钟。仅供本插件使用，保留现有安装和配置，不修改系统 PATH。', 'Install DeepSeek Harness CLI'],
  ]) {
    const issue = failure('cli', 'dsh --version 运行超时。', {
      title: 'DeepSeek Harness CLI', guide: '未找到 npm，请安装含 npm 的 Node.js 后复检。 解决步骤',
      repair: { token: 'local-id', label, detail }, aiRepair: { token: 'ai-id', preview: '原始预览', detail },
      link: { label: '帮助', url: 'https://example.org/' },
    });
    const original = structuredClone(issue);
    const row = localize(issue, { engine: 'dsh' });
    assert.deepEqual(issue, original);
    assert.equal(row.repair.label, expected);
    assert.equal(row.repair.token, issue.repair.token);
    assert.ok(row.repair.detail.includes(workspace));
    assert.match(row.repair.detail, /system PATH/);
    assert.deepEqual(row.aiRepair, { ...issue.aiRepair, detail: row.repair.detail });
    assert.deepEqual(row.link, issue.link);
    assert.match(row.guide, /npm.*where\.exe dsh.*24\.22\.3/);
    assert.doesNotMatch(row.message + row.guide + row.repair.detail.replace(workspace, ''), chinese);
  }
});

test('English errors cover prerequisite, project scope, CLI and catalog failures', () => {
  for (const item of [
    failure('runtime', '插件需要 Node.js 22 或更高版本，当前为 20.0.0。'),
    failure('files', '运行版本 v4.2.1 · ' + workspace + '。清单版本为 4.2.2，请完整更新并重启客户端。'),
    failure('files', '插件文件缺失、损坏或不可读 · plugin.json'),
    failure('data', '路径被文件占用 · ' + workspace), failure('output', '可用空间或磁盘配额不足 · ' + workspace),
    failure('workspace', '项目目录不存在。'), failure('workspace', '无法完成目录读写和清理 · ' + workspace),
    failure('settings', '无法读取 projects 下该项目的配置，原配置已保留。', {
      guide: '请先备份 ' + workspace + '，检查相应文件是否可读、JSON 格式是否完整，或从备份恢复该文件。无需删除任务记录。' }),
    failure('shell', 'powershell.exe 启动超时。'), failure('cli', '已跳过版本检查。', { status: 'warning' }),
    failure('cli', '当前 OpenCode 不支持 opencode acp。'),
    failure('models', '未列出模型，请检查 OpenCode 供应商配置。'), failure('models', '模型列表输出过大。'),
    failure('models', '读取模型列表超时。'), failure('models', 'CLI 暂不可用，已跳过模型检查。'),
  ]) {
    const row = localize(item);
    assert.ok(row.message && row.guide);
    assert.equal(row.status, item.status);
    assert.equal((row.message + row.guide).includes(workspace), (item.message + item.guide).includes(workspace));
    assert.doesNotMatch((row.message + row.guide).replaceAll(workspace, ''), chinese);
  }
});

test('English repair outcomes distinguish a successful change from a failed recheck', () => {
  assert.match(englishRepairMessage('DeepSeek Harness 0.3.0-rc.2 已安装至插件目录。 该项复检未通过，请查看解决步骤。'), /installed.*failed/);
  assert.match(englishRepairMessage('Windows PowerShell 5.1 路径已恢复。 该项复检已通过。'), /Restored.*passed/);
  assert.match(englishRepairMessage('没有足够权限，请检查插件数据目录及程序的读写权限。 无法完成复检，请重新运行自检。'), /Permission denied.*Recheck failed/);
  assert.match(englishRepairMessage('修复超时，请检查网络连接或程序响应后重试。 当前范围已改变，请重新检查。'), /timed out.*scope changed/);
  assert.match(englishRepairMessage('修复方案已失效，请重新运行自检。'), /expired/);
});
