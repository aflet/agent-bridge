import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { scenario } from './helpers.mjs';
import { createScratch, cleanupScratch } from '../src/jobs.mjs';
import { decidePermission, pendingPermission, permissionController } from '../src/permissions.mjs';
import { environmentProbe, commandPolicy } from '../src/command-permissions.mjs';
import { listRules, rememberRule, revokeRule, withRuleWrite } from '../src/permission-rules.mjs';

const windows = { skip: process.platform !== 'win32' && '需要 Windows' };
const probe = '$tools = \'python\',\'py\',\'node\',\'msedge\',\'chrome\',\'weasyprint\'; foreach($t in $tools){ $c = Get-Command $t -ErrorAction SilentlyContinue; if($c){ Write-Output "$t`t$($c.Source)" } else { Write-Output "$t`tNOT_FOUND" } }; ' +
  '$paths = @(\'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe\',\'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe\'); foreach($x in $paths){ if(Test-Path -LiteralPath $x){ Write-Output "EXE`t$x" } }';
test('只自动通过已知工具的字面量查询，完整核对 PowerShell 检测脚本', () => {
  for (const command of [probe, 'Get-Command python, py, node -ErrorAction SilentlyContinue',
    'where.exe python', 'command -v node', 'Test-Path -LiteralPath "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"']) {
    assert.ok(environmentProbe(command), command);
    for (const suffix of ['; Remove-Item a', ' | Out-File a', '\nwhoami', ' && npm install', ' > report']) {
      assert.equal(environmentProbe(command + suffix), false);
    }
  }
  for (const input of ['Get-Command $(whoami)', 'where.exe *', 'Get-Command python; node', 'python --version',
    probe.replace('python', '$(Get-Date)'), probe.replace('$c.Source', '$c.Source; Get-Date'),
    probe.replace('Test-Path', 'Remove-Item'), probe.replace('chrome.exe', 'other.exe')]) {
    assert.equal(environmentProbe(input), false, input);
  }
});

function session(s, engine, permissionMode = 'smart', workspace = s.workspace) {
  const directory = path.join(s.data, 'jobs', randomUUID());
  fs.mkdirSync(directory, { recursive: true });
  const job = { workspace, engine, permissionMode, directory, stopRequest: path.join(directory, 'stop.request') };
  const controller = permissionController(job, { lifetime: 30_000 });
  const options = ['reject_once', 'allow_always', 'allow_once'].map(kind => ({ kind, optionId: kind }));
  const invoke = async (toolCall, decision) => {
    const result = controller.request({ toolCall, options }, new AbortController().signal);
    await delay(10);
    const pending = pendingPermission(directory);
    if (decision) {
      assert.ok(pending, 'expected a permission prompt');
      if (['always', 'block', 'task'].includes(decision)) assert.ok(pending.rule);
      else if (!pending.rule) assert.throws(() => decidePermission(job, { token: pending.token, decision: 'always' }));
      decidePermission(job, { token: pending.token, decision });
    } else assert.equal(pending, undefined);
    return (await result).outcome.optionId;
  };
  return { job, invoke };
}

function shellFor(engine, workspace) {
  return command => engine === 'dsh'
    ? { kind: 'other', title: 'pwsh', rawInput: { command } }
    : engine === 'claude'
      ? { kind: 'execute', title: command, _meta: { claudeCode: { toolName: 'PowerShell' } }, rawInput: { command } }
      : { kind: 'execute', name: 'shell', title: command, locations: [{ path: workspace }], rawInput: { command, cwd: workspace } };
}

const workspaceProbe = dir => `if (Test-Path -LiteralPath '${dir}') { 'DIR_EXISTS'; Get-ChildItem -LiteralPath '${dir}' -Force | Select-Object -ExpandProperty Name } else { 'DIR_MISSING' }; 'OPENCODE_TASK_TEMP=' + $env:OPENCODE_TASK_TEMP; 'TEMP=' + $env:TEMP`;
const showTaskTemp = 'Write-Output "OPENCODE_TASK_TEMP=$env:OPENCODE_TASK_TEMP"';
const findPython = 'Get-Command python,py -ErrorAction SilentlyContinue | Format-Table -AutoSize Name,Source';
const bashTemp = String.raw`printf 'OPENCODE_TASK_TEMP=%s\n' "$OPENCODE_TASK_TEMP"; printf 'TMP=%s\nTEMP=%s\n' "$TMP" "$TEMP"`;

for (const engine of ['opencode', 'dsh', 'claude']) {
  test(engine + ' 仅智能模式自动通过带标签的临时目录查询和工具位置表格', windows, async t => {
    const s = scenario(t);
    const shell = shellFor(engine, s.workspace);
    const request = shell(showTaskTemp);
    const { invoke } = session(s, engine);
    const bash = { kind: engine === 'dsh' ? 'other' : 'execute', title: 'Bash', rawInput: { command: bashTemp } };
    assert.equal(await invoke(bash), 'allow_once');
    assert.equal(await session(s, engine, 'ask').invoke(bash, 'once'), 'allow_once');
    assert.equal(await session(s, engine, 'strict').invoke(bash), 'reject_once');
    assert.equal(await invoke(request), 'allow_once');
    assert.equal(await invoke(shell(findPython)), 'allow_once');
    assert.equal(await invoke(shell(findPython + ' | Set-Content file'), 'deny'), 'reject_once');
    assert.equal(await session(s, engine, 'ask').invoke(shell(findPython), 'once'), 'allow_once');
    assert.equal(await session(s, engine, 'strict').invoke(shell(findPython)), 'reject_once');
    assert.equal(await invoke(shell(showTaskTemp + '; Write-Output "TEMP=$env:TEMP"')), 'allow_once');
    assert.equal(await session(s, engine, 'ask').invoke(request, 'once'), 'allow_once');
    assert.equal(await session(s, engine, 'strict').invoke(request), 'reject_once');
    assert.equal(await invoke(shell(showTaskTemp + '; Write-Output "extra"'), 'deny'), 'reject_once');
    assert.deepEqual(listRules(s.data), []);
  });

  test(engine + ' 仅智能模式自动通过当前目录文件名和临时目录变量的组合查询', windows, async t => {
    const s = scenario(t);
    const shell = shellFor(engine, s.workspace);
    const command = workspaceProbe(s.workspace);
    const { invoke } = session(s, engine);
    assert.equal(await invoke(shell(command)), 'allow_once');
    assert.equal(await session(s, engine, 'ask').invoke(shell(command), 'once'), 'allow_once');
    assert.equal(await session(s, engine, 'strict').invoke(shell(command)), 'reject_once');
    assert.equal(await invoke(shell(workspaceProbe(s.newWorkspace())), 'deny'), 'reject_once');
    assert.equal(await invoke(shell(command + '; Remove-Item file'), 'deny'), 'reject_once');
    const expanded = shell(command);
    expanded.rawInput.sandbox_permissions = 'danger-full-access';
    assert.equal(await invoke(expanded, 'deny'), 'reject_once');
    assert.deepEqual(listRules(s.data), []);
  });

  test(engine + ' 智能识别环境探测，按命令、项目和执行器复用，可撤销，拒绝优先', windows, async t => {
    const s = scenario(t);
    const shell = shellFor(engine, s.workspace);
    const { invoke } = session(s, engine);
    assert.equal(await invoke(shell('Get-Command python')), 'allow_once');
    const status = shell('git status --short');
    assert.equal(await invoke(status, 'task'), 'allow_once');
    assert.equal(await invoke(status), 'allow_once');
    assert.deepEqual(listRules(s.data), []);
    assert.equal(await session(s, engine).invoke(status, 'always'), 'allow_once');
    const [rule] = listRules(s.data);
    assert.equal(rule.value, 'git status --short');
    assert.equal(rule.engine, engine);
    const next = session(s, engine);
    assert.equal(await next.invoke(status), 'allow_once');
    assert.equal(await next.invoke(shell('git status'), 'once'), 'allow_once');
    assert.equal(await session(s, engine, 'ask').invoke(status, 'once'), 'allow_once');
    assert.equal(await session(s, engine, 'strict').invoke(status), 'reject_once');
    assert.equal(await session(s, engine, 'smart', s.newWorkspace()).invoke(status, 'deny'), 'reject_once');
    assert.equal(await session(s, engine === 'claude' ? 'opencode' : 'claude').invoke(status, 'deny'), 'reject_once');
    revokeRule(s.data, rule.id);
    assert.equal(await next.invoke(status, 'block'), 'reject_once');
    assert.equal(await invoke(status), 'reject_once');
    assert.equal(listRules(s.data)[0].effect, 'deny');
    for (const command of ['npm install', 'Remove-Item file', 'Get-Location; Get-Date', 'git status >> test']) {
      assert.equal(commandPolicy(shell(command), next.job, command), undefined);
      assert.equal(await next.invoke(shell(command), 'deny'), 'reject_once');
    }
    const escalation = shell('Get-Command python');
    escalation.rawInput.sandbox_permissions = 'danger-full-access';
    assert.equal(await next.invoke(escalation, 'deny'), 'reject_once');
  });
}

test('临时目录文本仅允许固定变量和匹配标签，表达式、其他变量和额外操作不自动通过', () => {
  const job = { engine: 'claude' };
  const shell = shellFor(job.engine);
  const automatic = command => commandPolicy(shell(command), job, command)?.automatic === true;
  for (const name of ['OPENCODE_TASK_TEMP', 'TEMP', 'TMP', 'TMPDIR']) {
    const variable = '$env:' + name;
    const braced = '${env:' + name + '}';
    for (const command of [
      variable, braced, '"' + variable + '"', 'Write-Output "' + name + '=' + variable + '"',
      'Write-Output "' + name + ': ' + braced + '"', 'Write-Output (' + variable + ')',
      'Write-Host "' + name + ' = ' + variable + '"', 'echo "' + variable + '"',
      'Write-Output ("' + name + '=" + ' + variable + ')',
    ]) assert.equal(automatic(command), true, command);
  }
  for (const command of [
    'Write-Output "TEMP=$env:PATH"', 'Write-Output "TEMP=$env:OPENCODE_TASK_TEMP"',
    'Write-Output "TEMP=${env:TEMP_EXTRA}"', 'Write-Output "TEMP=$env:TEMP$env:HOME"',
    'Write-Output "TEMP=$($env:TEMP)"', 'Write-Output "TEMP=$env:TEMP$(Get-Date)"',
    'Write-Output "TEMP=$env:TEMP`n"', 'Write-Output (Get-Date)', 'Write-Output $env:TEMP.Length',
    'Write-Output "TEMP=$env:TEMP" -NoEnumerate', showTaskTemp + ' > file',
    showTaskTemp + '; Get-ChildItem Env:', showTaskTemp + ' | Set-Content file',
    showTaskTemp + '\nWrite-Output $env:TEMP', showTaskTemp + '; python build_99.py',
  ]) assert.equal(automatic(command), false, command);
});

test('Bash 临时路径只能输出带引号的指定变量，校验每个格式和对应参数', () => {
  const job = { engine: 'claude' };
  const automatic = command => commandPolicy({ kind: 'execute', _meta: { claudeCode: { toolName: 'Bash' } },
    rawInput: { command } }, job, command)?.automatic === true;
  for (const command of [bashTemp, 'echo "${TMPDIR}"', 'echo "TEMP=$TEMP"; echo "$TMP"',
    'printf "%s" "${OPENCODE_TASK_TEMP}"',
  ]) assert.equal(automatic(command), true, command);
  for (const command of [
    bashTemp.replace('$TEMP', '$HOME'), bashTemp.replace('$TMP', '$TEMP'), bashTemp.replace('%s', '%b'),
    bashTemp.replace('"$TMP"', '$TMP'), bashTemp.replace('$TMP', '$(pwd)'), bashTemp + ' > tmp.txt',
    bashTemp + '; pwd', bashTemp + ' | tee output', 'echo "${TEMP:-other}"', 'echo "$TMP" && date',
    'echo "$TEMP$HOME"', 'echo "$tmp"', 'printf "%s" "$TEMP" "$TMP"', 'printf "%s%s" "$TEMP"',
  ]) assert.equal(automatic(command), false, command);
  assert.equal(commandPolicy(shellFor('claude')(bashTemp), job, bashTemp), undefined);
});

test('工具位置查询仅可选择已知输出字段，拒绝计算属性、重定向或多余管道', () => {
  const job = { engine: 'claude' };
  const shell = shellFor(job.engine);
  const automatic = command => commandPolicy(shell(command), job, command)?.automatic === true;
  for (const command of [findPython, showTaskTemp + '; ' + findPython,
    'Get-Command python | Select-Object -ExpandProperty Source',
    'Get-Command py | Format-Table Name, Version -AutoSize',
    'Get-Command node | Format-List -Property Name,Path',
  ]) assert.equal(automatic(command), true, command);
  for (const command of [
    findPython.replace('python,py', '*'), findPython.replace('python,py', '$(Get-Date)'),
    findPython.replace('Name,Source', 'Name,Definition'), findPython + ' | Out-File report.txt',
    findPython.replace('Name,Source', '@{Expression={Get-Date}}'), findPython + ' > report.txt',
    findPython + '; python build_99.py', 'Get-Command python | Select-Object -ExpandProperty *',
    'Get-Command python | Select-Object -Property Name -AutoSize', 'Get-Command py |',
  ]) assert.equal(automatic(command), false, command);
  assert.equal(commandPolicy({kind: 'execute', name: 'bash', rawInput: {command: findPython}}, job, findPython), undefined);
});

test('独立目录查询和组合探测仅允许固定命令、当前目录和任务临时变量', windows, t => {
  const s = scenario(t);
  const { workspace } = s;
  const job = { workspace, engine: 'opencode' };
  const shell = shellFor(job.engine, workspace);
  const check = `Test-Path -LiteralPath '${workspace}' -PathType Container`;
  const list = `Get-ChildItem -LiteralPath '${workspace}' -Force -Name`;
  const queries = [check, list, 'Get-Command python', '$env:TEMP', 'Write-Output $env:OPENCODE_TASK_TEMP'];
  const combined = queries.join('; ');
  for (const command of [...queries, combined]) {
    assert.equal(commandPolicy(shell(command), job, command)?.automatic, true, command);
  }
  for (const command of [
    combined.replace(list, list.replace(workspace, s.newWorkspace())),
    combined.replace('python', '$(Get-Date)'),
    combined.replace('Get-Command python', 'which python'),
    combined.replace(' -Name', ''),
    combined.replace('$env:TEMP', '$env:TEMP; $env:USERPROFILE'),
    combined + '; python build_99.py',
    list + ' | Set-Content listing.txt',
  ]) assert.equal(commandPolicy(shell(command), job, command), undefined, command);
});

test('目录探测逐条核对两个路径、变量、管道和工具，越界或混入其他操作不可自动授权', windows, t => {
  const s = scenario(t);
  const { workspace } = s;
  const job = { workspace, engine: 'claude' };
  const shell = shellFor(job.engine, workspace);
  const command = workspaceProbe(workspace);
  const external = s.newWorkspace();
  const junction = path.join(workspace, 'outside');
  fs.symlinkSync(external, junction, 'junction');
  for (const unsafe of [
    command.replace(workspace, external),
    command.replace(`Get-ChildItem -LiteralPath '${workspace}'`, `Get-ChildItem -LiteralPath '${external}'`),
    workspaceProbe(workspace + '\\..'), workspaceProbe(junction),
    command.replace(`'${workspace}'`, `"${workspace}$(Get-Date)"`),
    command.replace('-Force', '-Recurse -Force'),
    command.replace('Select-Object', 'Out-File names; Select-Object'),
    command.replace("'DIR_MISSING'", "'DIR_MISSING'; npm install"),
    command.replace('$env:TEMP', '$env:PATH'),
    command + ' > listing.txt', command + '\nGet-Content file',
  ]) assert.equal(commandPolicy(shell(unsafe), job, unsafe), undefined, unsafe);
  assert.equal(commandPolicy({ kind: 'execute', name: 'bash', rawInput: { command } }, job, command), undefined);
});

test('智能模式仅自动新建任务自己的临时脚本及已确认交付文件，不授权运行、覆盖或跨任务访问', windows, async t => {
  const s = scenario(t);
  const { job, invoke } = session(s, 'claude');
  const prepare = job => {
    job.ticket = path.basename(job.directory);
    job.scratch = path.join(job.directory, 'temp');
    job.scratchOwner = path.join(job.directory, 'temp-owner.json');
    return path.join(createScratch(job), 'build_99.py');
  };
  const file = prepare(job);
  const make = name => ({ kind: 'edit', name: 'Write', title: 'Write ' + name,
    rawInput: { file_path: name, content: 'print(99)' }, locations: [{ path: name }],
    content: [{ type: 'diff', oldText: null, newText: 'print(99)', path: name }] });
  assert.equal(await invoke(make(file)), 'allow_once');
  const out = path.join(s.workspace, '99乘法表.pdf');
  job.realTargets = [out];
  assert.equal(await invoke(make(out)), 'allow_once');
  fs.writeFileSync(out, 'original');
  assert.equal(await invoke(make(out), 'deny'), 'reject_once');
  assert.equal(await invoke(make(path.join(s.workspace, 'other.pdf')), 'deny'), 'reject_once');
  assert.equal(await invoke(make(prepare(session(s, 'claude').job)), 'deny'), 'reject_once');
  assert.equal(await invoke({ kind: 'execute', name: 'PowerShell', rawInput: { command: 'python ' + file } }, 'deny'), 'reject_once');
  const expanded = make(file);
  expanded.rawInput.sandbox_permissions = 'danger-full-access';
  assert.equal(await invoke(expanded, 'deny'), 'reject_once');
  fs.writeFileSync(file, 'original');
  assert.equal(await invoke(make(file), 'deny'), 'reject_once');
  cleanupScratch(job);
  fs.mkdirSync(job.scratch);
  assert.equal(await invoke(make(file), 'deny'), 'reject_once');
  const ask = session(s, 'claude', 'ask');
  assert.equal(await ask.invoke(make(prepare(ask.job)), 'deny'), 'reject_once');
  const strict = session(s, 'claude', 'strict');
  assert.equal(await strict.invoke(make(prepare(strict.job))), 'reject_once');
  assert.deepEqual(listRules(s.data), []);
});

test('目录授权不越界，已拒绝文件优先，撤销立即生效', windows, async t => {
  const s = scenario(t);
  const folder = s.newWorkspace();
  const other = s.newWorkspace();
  const file = path.join(folder, 'input.txt');
  const external = path.join(other, 'external.txt');
  const secret = path.join(folder, '.env');
  for (const f of [file, external, secret]) fs.writeFileSync(f, 'example');
  const link = path.join(folder, 'outside');
  fs.symlinkSync(other, link, 'junction');
  const call = name => ({ kind: 'read', rawInput: { path: name } });
  const { invoke } = session(s, 'claude');
  const id = rememberRule(s.data, s.workspace, { kind: 'directory', value: folder }, 'allow');
  assert.equal(await invoke(call(file)), 'allow_once');
  assert.equal(await invoke(call(secret), 'deny'), 'reject_once');
  assert.equal(await invoke(call(path.join(link, 'external.txt')), 'deny'), 'reject_once');
  const block = rememberRule(s.data, s.workspace, { kind: 'read', value: file }, 'deny');
  assert.equal(await invoke(call(file)), 'reject_once');
  revokeRule(s.data, block);
  revokeRule(s.data, id);
  assert.equal(await invoke(call(file), 'always'), 'allow_once');
  assert.equal(await session(s, 'opencode').invoke(call(file)), 'allow_once');
  assert.equal(await session(s, 'dsh', 'ask').invoke(call(file), 'deny'), 'reject_once');
});

test('并行记住相同授权只生成一条规则，撤销旧编号不会影响后续授权', windows, async t => {
  const s = scenario(t);
  const target = { kind: 'directory', value: s.newWorkspace() };
  const remember = () => withRuleWrite(s.data, () => rememberRule(s.data, s.workspace, target, 'allow'));
  const created = await Promise.all([remember(), remember(), remember()]);
  assert.equal(created.filter(Boolean).length, 1);
  const [rule] = listRules(s.data);
  revokeRule(s.data, rule.id);
  const fresh = await remember();
  revokeRule(s.data, rule.id);
  assert.deepEqual(listRules(s.data).map(item => item.id), [fresh]);
});

test('确认卡只能记住本次明确展示并勾选的输入，管理页可查可撤销', windows, async t => {
  const s = scenario(t);
  const dest = s.newWorkspace();
  const input = path.join(s.workspace, 'source.txt');
  fs.writeFileSync(input, 'source');
  const a = await s.start();
  await a.settings({ enabled: true });
  const prepare = async () => {
    const pending = await a.rawCall('execute_plan', { workspace: s.workspace, requestId: randomUUID(),
      suggestedWorkspace: dest, plan: { goal: '读取输入', inputPaths: [input], steps: ['读取文件'] } });
    return a.status(pending.structuredContent.ticket);
  };
  const { ticket, choice } = await prepare();
  const { initial, suggestedReads } = choice.access;
  assert.deepEqual(suggestedReads, [{ path: input, directory: false }]);
  const launch = access => a.rawCall('execution_choice', { ticket, token: choice.token, action: 'confirm',
    selection: initial.defaults[initial.engine], access: { workspace: dest, permissionMode: 'smart', rememberReads: true, ...access } });
  const list = extra => a.rawCall('permission_rules', { panel: a.panel, action: 'list', ...extra });
  assert.ok((await list({ panel: randomUUID() })).isError);
  assert.ok((await launch({ readPaths: [s.workspace], readPreview: [{ path: s.workspace, directory: true }] })).isError);
  assert.deepEqual((await list()).structuredContent.rules, []);
  const result = await launch({ readPaths: [input], readPreview: suggestedReads });
  assert.ok(!result.isError, result.content[0].text);
  await a.until(ticket, 'done');
  const [rule] = (await list()).structuredContent.rules;
  assert.equal(rule.workspace, dest);
  assert.equal(rule.value, input);
  assert.equal((await prepare()).choice.access.suggestedReads[0].remembered, true);
  assert.ok((await list({ action: 'revoke', id: '../bad' })).isError);
  assert.deepEqual((await list({ action: 'revoke', id: rule.id })).structuredContent.rules, []);
});
