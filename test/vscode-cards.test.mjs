import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { startConversationCards } from '../src/conversation-cards.mjs';
import { vscodeCardsScript, watchVSCodeCard } from '../src/vscode-cards.mjs';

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
    desktop(dir) { calls.push(dir); return () => calls.push('stop'); },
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
  for (const invalid of [null, [ticket], 'abc', ticket + "'"]) assert.equal(watchVSCodeCard(42, invalid), undefined);
});

// Exercise the shipped PowerShell logic against an in-memory accessibility tree.
// No installed editor, user window or mouse/keyboard input is involved.
test('only the live handoff group is expanded, once, without overriding manual choices', {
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
$button | Add-Member ScriptMethod GetCurrentPattern { param($patternId) $pattern }
$group | Add-Member NoteProperty First $box
function Start-Sleep { param($Milliseconds) $group.First = $button }
function Get-BridgeViews($processId) {
    $view = [pscustomobject]@{}
    $view | Add-Member ScriptMethod FindFirst {
        param($requestedScope,$condition)
        if ($condition.Value -ne $item.Current.ClassName) { throw 'wrong ticket' }
        $item
    }
    $view
}
Watch-BridgeCard 42 '${ticket}'
if ($pattern.Count -ne 1) { throw 'did not expand the Chinese group' }
# Once visible, even a collapsed header is left alone.
Show-BridgeGroup $group
if ($pattern.Count -ne 1) { throw 'manual collapse reversed' }
$group.First = $box
$frame.Current.Name = 'App view for opencode_delegate'
$button.Current.Name = 'Worked for 1m 20s'
Watch-BridgeCard 42 '${ticket}'
if ($pattern.Count -ne 2) { throw 'did not expand the English group' }
$group.First = $box
$pattern.Current.ExpandCollapseState = 'Expanded'
Show-BridgeGroup $group
$pattern.Current.ExpandCollapseState = 'Collapsed'
$group.First = $box
$button.Current.HasKeyboardFocus = $true
Show-BridgeGroup $group
$group.First = $box
$button.Current.HasKeyboardFocus = $false
$button.Current.Name = 'Run command'
Show-BridgeGroup $group
if ($pattern.Count -ne 2) { throw 'unexpected toggle' }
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
$button.Current.Name = '已运行 11 秒'
$group.First = $box
$script:stepCount = 0
function Start-Sleep {
    param($Milliseconds)
    $script:stepCount++
    switch ($script:stepCount) {
        1 { $heading.Next = $script:group; $script:group.First = $script:button }
        2 { $box.Parent = $null; $script:group.First = $hook }
        3 { $script:group.First = $script:button }
        default { throw 'continued after the first fold' }
    }
}
Watch-BridgeCard 42 '${ticket}'
if ($pattern.Count -ne 3 -or $script:stepCount -ne 3) { throw 'lost the flat handoff or toggled too early' }
Show-BridgeGroup $group
if ($pattern.Count -ne 3) { throw 'reopened a manually folded card' }
$box.Parent = $turn
$box.Previous = $group
if (Get-BridgeGroup $item) { throw 'crossed an existing fold' }
$box.Previous = $hook
$hook.Previous = $null
if (Get-BridgeGroup $item) { throw 'guessed a missing heading' }
$box.Previous = $heading
function Start-Sleep { param($Milliseconds) $box.Parent = $null; $heading.Next = $null }
Watch-BridgeCard 42 '${ticket}'
if ($pattern.Count -ne 3) { throw 'expanded a different reply' }
$box.Parent = $turn
$button.Current.IsEnabled = $false
function Start-Sleep { param($Milliseconds) $box.Parent = $null; $heading.Next = $script:group }
Watch-BridgeCard 42 '${ticket}'
if ($pattern.Count -ne 3) { throw 'expanded a disabled group' }
'ok'
`;
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', vscodeCardsScript + fakeHost],
    { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  assert.equal(output.trim(), 'ok');
});
