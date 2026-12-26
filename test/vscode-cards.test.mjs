import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setImmediate as flush, setTimeout as delay } from 'node:timers/promises';
import { startConversationCards, pendingForPage } from '../src/conversation-cards.mjs';
import { vscodeCardsScript, watchVSCodeCard, watchDesktopCard } from '../src/vscode-cards.mjs';

const ticket = '11223344-1234-4567-abcd-001122334455';

test('VS Code handles early handoffs and stops only outstanding watchers on shutdown', async () => {
  const calls = [];
  const children = [];
  const cards = startConversationCards({
    detect: async () => 42,
    desktop: () => assert.fail('VS Code must not start a desktop observer'),
    watch(id, task) {
      calls.push([id, task]);
      const child = Object.assign(new EventEmitter(), { kill() { this.killed = true; } });
      children.push(child);
      return child;
    },
  });
  cards.handoff(ticket);
  await flush();
  children[0].emit('close');
  cards.handoff('second');
  await flush();
  cards.stop();
  cards.handoff('late');
  await flush();
  assert.deepEqual(calls, [[42, ticket], [42, 'second']]);
  assert.equal(children[0].killed, undefined);
  assert.equal(children[1].killed, true);
});

test('desktop observation stays independent and a late host detection never reopens a closed session', async () => {
  const calls = [];
  const options = {
    appData: 'local',
    detect: async () => undefined,
    desktop(dir) { calls.push(dir); return { sync() {}, stop() { calls.push('stop'); } }; },
    watch: () => assert.fail('desktop must not start the VS Code helper'),
  };
  const cards = startConversationCards(options);
  cards.handoff(ticket);
  await flush();
  cards.stop();
  cards.stop();
  const early = startConversationCards(options);
  early.handoff(ticket);
  early.stop();
  await flush();
  assert.deepEqual(calls, ['local', 'stop']);
});

test('a watcher requires a numeric editor pid and an exact task UUID', () => {
  for (const id of [0, -1, '42', null]) assert.equal(watchVSCodeCard(id, ticket), undefined);
  assert.equal(watchDesktopCard('invalid', ticket), undefined);
  assert.equal(watchDesktopCard(ticket, 'invalid'), undefined);
  for (const invalid of [null, [ticket], 'abc', ticket + "'"]) assert.equal(watchVSCodeCard(42, invalid), undefined);
});

test('独立版没有调试连接也按会话与任务启动监听，重复交接不重复启动，取消时退出', async () => {
  const calls = [];
  const child = Object.assign(new EventEmitter(), { kill() { this.killed = true; } });
  const cards = startConversationCards({
    detect: async () => undefined,
    desktop: () => undefined,
    watchDesktop(id, job) { calls.push([id, job]); return child; },
  });
  const conversation = '22334455-1234-4567-abcd-001122334455';
  cards.handoff('cancelled-early', conversation);
  cards.release('cancelled-early');
  cards.handoff(ticket, conversation);
  cards.handoff(ticket, conversation);
  await flush();
  assert.deepEqual(calls, [[conversation, ticket]]);
  cards.release(ticket);
  assert.equal(child.killed, true);
  cards.stop();
});

test('只在等待确认时保护本次分组，确认即停止，其他窗口决定或过期也会释放', async (t) => {
  const conversation = '22334455-1234-4567-abcd-001122334455';
  const other = '32334455-1234-4567-abcd-001122334455';
  const pending = new Set(['first', 'second', 'third']);
  const stopped = [];
  let firstPage, secondPage;
  const cards = startConversationCards({
    detect: async () => undefined,
    isPending: id => pending.has(id),
    desktop(_dir, active) {
      return { stop() {}, sync() {
        firstPage = pendingForPage(active, '/c/' + conversation);
        secondPage = pendingForPage(active, '/c/' + other + '/');
      } };
    },
    watchDesktop(_conversation, id) {
      return Object.assign(new EventEmitter(), { kill() { stopped.push(id); } });
    },
  });
  t.after(() => cards.stop());
  cards.handoff('first', conversation, 'turn-1');
  cards.handoff('second', other, 'turn-2');
  cards.handoff('third', conversation, 'turn-3');
  cards.handoff('already-started', other, 'old-turn');
  await flush();
  assert.deepEqual(firstPage, [{ ticket: 'first', requestId: 'turn-1' }, { ticket: 'third', requestId: 'turn-3' }]);
  assert.deepEqual(secondPage, [{ ticket: 'second', requestId: 'turn-2' }]);
  pending.delete('first');
  cards.release('first');
  assert.deepEqual(stopped, ['first']);
  assert.deepEqual(firstPage, [{ ticket: 'third', requestId: 'turn-3' }]);
  cards.handoff('first', conversation, 'turn-1');
  await flush();
  assert.deepEqual(firstPage, [{ ticket: 'third', requestId: 'turn-3' }]);
  pending.clear();
  await delay(650);
  assert.deepEqual(stopped, ['first', 'second', 'third']);
  assert.deepEqual(firstPage, []);
  assert.deepEqual(secondPage, []);
});

// Exercise the shipped PowerShell logic against an in-memory accessibility tree.
// No installed editor, user window or mouse/keyboard input is involved.
test('verified handoffs reopen on repeated folds in VS Code and standalone desktop, without activating other buttons', {
  skip: process.platform !== 'win32',
}, () => {
  const fakeHost = String.raw`
function New-BridgeNode($kind, $name, $class, $parent) {
    [pscustomobject]@{ Parent=$parent; Current=@{ ControlType=$kind; Name=$name; ClassName=$class; IsEnabled=$true } }
}
$walker = [pscustomobject]@{}
$walker | Add-Member ScriptMethod GetParent { param($node) $node.Parent }
$walker | Add-Member ScriptMethod GetFirstChild { param($node) $node.First }
$walker | Add-Member ScriptMethod GetPreviousSibling { param($node) $node.Previous }
$walker | Add-Member ScriptMethod GetNextSibling { param($node) $node.Next }
$turn = New-BridgeNode $type::Group '' 'relative flex flex-col gap-y-3' $null
$group = New-BridgeNode $type::Group '' 'relative' $turn
$box = New-BridgeNode $type::Group '' 'rounded-md border border-border' $group
$frame = New-BridgeNode $type::Document 'App view for opencode_execute_plan' '' $box
$card = New-BridgeNode $type::Document 'Agent Bridge' '' $frame
$item = New-BridgeNode $type::StatusBar '' 'agent-bridge-${ticket}' $card
$item.Current.AutomationId = 'last'
$button = New-BridgeNode $type::Button '已运行 35 秒' 'group flex items-center gap-1 tabular-nums' $group
$pattern = [pscustomobject]@{ Current=@{ ExpandCollapseState='Collapsed' }; Count=0 }
$pattern | Add-Member ScriptMethod Expand { $this.Count++ }
$button | Add-Member ScriptMethod TryGetCurrentPattern {
    param($patternId, $output)
    if ($patternId -ne $expand) { throw 'unexpected action pattern' }
    $output.Value = $script:pattern
    return $true
}
$group | Add-Member NoteProperty First $box
$group.First = $button
$verified = Get-BridgeGroup $item
if (!$verified.Group) { throw 'expected VS Code anchor' }
Show-BridgeGroup @verified
if ($pattern.Count -ne 1) { throw 'did not expand the Chinese group' }
$pattern.Current.ExpandCollapseState = 'Expanded'
Show-BridgeGroup @verified
if ($pattern.Count -ne 1) { throw 'already expanded' }
$pattern.Current.ExpandCollapseState = 'Collapsed'
$button.Current.HasKeyboardFocus = $true
Show-BridgeGroup @verified
if ($pattern.Count -ne 2) { throw 'manual collapse must be undone' }
$button.Current.HasKeyboardFocus = $false
$button.Current.IsEnabled = $false
Show-BridgeGroup @verified
$button.Current.IsEnabled = $true
$button.Current.Name = '确认执行'
Show-BridgeGroup @verified
if ($pattern.Count -ne 2) { throw 'disabled or action button' }
$frame.Current.Name = 'App view for opencode_await_result'
if (Get-BridgeGroup $item) { throw 'wait-only group' }
$frame.Current.Name = 'App view for opencode_execute_plan'
$card.Current.Name = 'Another app'
if (Get-BridgeGroup $item) { throw 'unrelated app' }
$card.Current.Name = 'Agent Bridge'
$turn.Current.ClassName = 'unrelated'
if (Get-BridgeGroup $item) { throw 'unrecognized group' }

# VS Code initially places the live card directly in the conversation.
# The frame disappears, a new wrapper appears, and only then is it folded.
$turn.Current.ClassName = 'relative flex flex-col gap-y-3'
$box.Parent = $turn
$heading = New-BridgeNode $type::Text 'Agent said' 'sr-only select-none m-0' $turn
$hook = New-BridgeNode $type::Group '' 'relative' $turn
$hook | Add-Member NoteProperty Previous $heading
$box | Add-Member NoteProperty Previous $hook
$heading | Add-Member NoteProperty Next $hook
$button.Current.Name = 'Worked for 1m 20s'
$flat = Get-BridgeGroup $item
if (!$flat.Heading) { throw 'missing delayed anchor' }
Show-BridgeGroup @flat
if ($pattern.Count -ne 2) { throw 'missing group' }
$heading.Next = $group
Show-BridgeGroup @flat
if ($pattern.Count -ne 2) { throw 'unrelated button while the card is live' }
$box.Parent = $null
Show-BridgeGroup @flat
if ($pattern.Count -ne 3) { throw 'delayed group' }
$box.Parent = $turn
$box.Previous = $group
if (Get-BridgeGroup $item) { throw 'crossed a fold in VS Code' }
$box.Previous = $hook
$hook.Previous = $null
if (Get-BridgeGroup $item) { throw 'guessed a missing heading' }
$desktopView = $true
$frame.Current.Name = '「opencode_execute_plan」的应用视图'
$button.Current.Name = '已工作 19s'
$button.Current.ClassName = ''
$box.Previous = $button
$verified = Get-BridgeGroup $item
if (!$verified.Button) { throw 'missed standalone sibling' }
Show-BridgeGroup @verified
Show-BridgeGroup @verified
if ($pattern.Count -ne 5) { throw 'lost recurring fold' }
$heading.Current.Name = '智能体说'
$heading.Current.ClassName = ''
$box.Previous = $heading
$heading.Next = $button
$flat = Get-BridgeGroup $item
if (!$flat.Heading) { throw 'missed standalone heading' }
Show-BridgeGroup @flat
if ($pattern.Count -ne 6) { throw 'missed the new localized duration' }
$view = New-BridgeNode $type::Document 'Project - Antigravity' '' $null
$view | Add-Member ScriptMethod GetCurrentPropertyValue { param($prop) $this.Current.Url }
$view | Add-Member ScriptMethod FindAll { param($scope, $condition) ,@($button) }
$ticketId = '11223344-1234-4567-abcd-001122334455'
$view.Current.Url = 'http://127.0.0.1:51234/c/' + $ticketId + '?project=demo'
if (!(Test-BridgePage $view $ticketId)) { throw 'missed exact local URL' }
if (Test-BridgePage $view '21223344-1234-4567-abcd-001122334455') { throw 'wrong conversation' }
$view.Current.Url = 'https://example.com/c/' + $ticketId
if (Test-BridgePage $view $ticketId) { throw 'external URL' }
$receipt = New-BridgeNode $type::Text '本次会话配置 AB-11223344-123' '' $turn
$button | Add-Member NoteProperty Next $receipt
if (!(Find-BridgeReceipt $view $ticketId)) { throw 'missing receipt' }
$receipt.Current.Name = '本次会话配置 AB-22223344-123'
if (Find-BridgeReceipt $view $ticketId) { throw 'wrong receipt' }
$receipt.Current.Name = '本次会话配置'
if (Find-BridgeReceipt $view $ticketId) { throw 'guessed a reply' }
$paragraph = New-BridgeNode $type::Group '' '' $turn
$ref = New-BridgeNode $type::Text 'AB-11223344-123' '' $paragraph
$paragraph | Add-Member NoteProperty First $ref
$receipt | Add-Member NoteProperty Next $paragraph
if (!(Find-BridgeReceipt $view $ticketId)) { throw 'lost formatted receipt' }
$receipt.Next = $heading
if (Find-BridgeReceipt $view $ticketId) { throw 'crossed reply boundary' }
'ok'
`;
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', vscodeCardsScript + fakeHost],
    { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  assert.equal(output.trim(), 'ok');
});
