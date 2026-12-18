import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const powershell = () => path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command'];
const execute = promisify(execFile);

export async function vscodeProcess() {
  const command = `
$ErrorActionPreference = 'Stop'
# Only follow the extension's agy -> extension host -> VS Code process chain.
$id = ${process.ppid}
for ($i = 0; $i -lt 5; $i++) {
    $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $id) -Property Name,ParentProcessId
    if ($i -eq 0) {
        if ($p.Name -ne 'agy.exe') { return }
    } else {
        if ($p.Name -notin 'Code.exe', 'Code - Insiders.exe') { return }
        if ((Get-Process -Id $id).MainWindowHandle -ne 0) { return $id }
    }
    $id = $p.ParentProcessId
}
`;
  try {
    const { stdout } = await execute(powershell(), [...args, command], { windowsHide: true, timeout: 8000 });
    if (/^[1-9]\d*$/.test(stdout.trim())) return Number(stdout);
  } catch { /* Detection is optional. */ }
}

// A live MCP frame may be a direct child of the conversation list. Chromium
// only exposes the Worked for group after the host unmounts that frame.
export const vscodeCardsScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$element = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
$type = [System.Windows.Automation.ControlType]
$walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
$expand = [System.Windows.Automation.ExpandCollapsePattern]::Pattern

function Get-BridgeViews($processId) {
    $owner = New-Object System.Windows.Automation.PropertyCondition $element::ProcessIdProperty,([int]$processId)
    $active = New-Object System.Windows.Automation.PropertyCondition $element::AutomationIdProperty,'active-frame'
    foreach ($window in $element::RootElement.FindAll($scope::Children, $owner)) {
        foreach ($view in $window.FindAll($scope::Descendants, $active)) {
            if ($view.Current.ControlType -eq $type::Document -and $view.Current.Name -eq 'Antigravity') { $view }
        }
    }
}

function Get-BridgeGroup($marker) {
    if ($marker.Current.AutomationId -ne 'last' -or $marker.Current.ControlType -ne $type::StatusBar) { return }
    $node = $marker
    for ($i = 0; $i -lt 16; $i++) {
        $node = $walker.GetParent($node)
        if (!$node) { return }
        if ($node.Current.ControlType -ne $type::Document) { continue }
        if ($node.Current.Name -ne 'Agent Bridge') { return }
        $frame = $walker.GetParent($node)
        if ($frame.Current.ControlType -ne $type::Document -or
            $frame.Current.Name -notmatch '\bopencode_(execute_plan|delegate)$') { return }
        $box = $walker.GetParent($frame)
        $group = $walker.GetParent($box)
        if ($group.Current.ControlType -ne $type::Group) { return }
        if ($group.Current.ClassName -eq 'relative' -and
            $walker.GetParent($group).Current.ClassName -match '^relative flex flex-col\b') { return @{ Group=$group } }
        if ($group.Current.ClassName -notmatch '^relative flex flex-col\b') { return }
        # Anchor to the exact reply heading preceding this live ticket, not
        # the last duration button in the window. Stop at an existing fold.
        $node = $box
        for ($step = 0; $step -lt 48; $step++) {
            $node = $walker.GetPreviousSibling($node)
            if (!$node) { return }
            if ($node.Current.ControlType -eq $type::Text -and $node.Current.ClassName -match '\bsr-only\b') {
                return @{ Heading=$node; Card=$box }
            }
            if (Get-BridgeToggle $node) { return }
        }
        return
    }
}

function Get-BridgeToggle($node) {
    if ($node.Current.ControlType -eq $type::Group -and $node.Current.ClassName -eq 'relative') {
        $node = $walker.GetFirstChild($node)
    }
    if ($node -and $node.Current.ControlType -eq $type::Button -and
        $node.Current.ClassName -match '^group flex items-center .*\btabular-nums\b' -and
        $node.Current.Name -match '^(Worked for|已运行|已執行)\s*<?\d') { return $node }
}

function Show-BridgeGroup($group, $heading, $card) {
    # A group that already has a header may have been folded by the user.
    if ($group -and $walker.GetFirstChild($group).Current.ControlType -eq $type::Button) { return }
    $deadline = [DateTime]::UtcNow.AddSeconds(90)
    while ([DateTime]::UtcNow -lt $deadline) {
        Start-Sleep -Milliseconds 180
        if ($heading) {
            try { if ($walker.GetParent($card)) { continue } }
            catch [System.Windows.Automation.ElementNotAvailableException] {}
            $group = $walker.GetNextSibling($heading)
            if (!$group) { return }
            $button = Get-BridgeToggle $group
            if (!$button) { continue }
        } else {
            $button = $walker.GetFirstChild($group)
            if ($button.Current.ControlType -ne $type::Button) { continue }
            if (!(Get-BridgeToggle $button)) { return }
        }
        if (!$button.Current.IsEnabled -or $button.Current.HasKeyboardFocus) { return }
        $pattern = $button.GetCurrentPattern($expand)
        if ($pattern.Current.ExpandCollapseState -eq 'Collapsed') { $pattern.Expand() }
        return
    }
}

function Watch-BridgeCard($processId, $ticket) {
    $marker = New-Object System.Windows.Automation.PropertyCondition $element::ClassNameProperty,('agent-bridge-' + $ticket)
    # Chromium can populate its accessibility tree after the first UIA query.
    $views = @()
    $deadline = [DateTime]::UtcNow.AddSeconds(12)
    do {
        if (!$views.Count) { $views = @(Get-BridgeViews $processId) }
        foreach ($view in $views) {
            $item = $view.FindFirst($scope::Descendants, $marker)
            if (!$item) { continue }
            $group = Get-BridgeGroup $item
            if ($group) { Show-BridgeGroup @group }
            return
        }
        Start-Sleep -Milliseconds 300
    } while ([DateTime]::UtcNow -lt $deadline)
}
`;

export function watchVSCodeCard(editor, ticket) {
  if (!Number.isSafeInteger(editor) || editor < 1 || typeof ticket !== 'string' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(ticket)) return;
  const command = vscodeCardsScript + `\nWatch-BridgeCard ${editor} '${ticket}'`;
  try {
    const child = spawn(powershell(), [...args, command], {
      stdio: 'ignore', windowsHide: true, timeout: 110_000,
    });
    child.on('error', () => {});
    child.unref();
    return child;
  } catch { /* Accessibility support is optional and must never block a handoff. */ }
}
