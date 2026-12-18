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

// In the VS Code webview a live group's toggle is hidden. When the turn ends
// the same group loses its iframe and gains a collapsed toggle. Keep the UIA
// element for that group only. Never search for a replacement by position.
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
        $group = $walker.GetParent($walker.GetParent($frame))
        if ($group.Current.ControlType -eq $type::Group -and $group.Current.ClassName -eq 'relative' -and
            $walker.GetParent($group).Current.ClassName -match '^relative flex flex-col\b') { return $group }
        return
    }
}

function Show-BridgeGroup($group) {
    $first = $walker.GetFirstChild($group)
    # A visible header on first observation may already reflect a user choice.
    if (!$first -or $first.Current.ControlType -eq $type::Button) { return }
    $deadline = [DateTime]::UtcNow.AddSeconds(90)
    while ([DateTime]::UtcNow -lt $deadline) {
        Start-Sleep -Milliseconds 250
        $button = $walker.GetFirstChild($group)
        if (!$button -or $button.Current.ControlType -ne $type::Button) { continue }
        if ($button.Current.Name -notmatch '^(Worked for|已运行|已執行)\s*<?\d' -or
            $button.Current.ClassName -notmatch '^group flex items-center .*\btabular-nums\b' -or
            !$button.Current.IsEnabled -or $button.Current.HasKeyboardFocus) { return }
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
            if ($group) { Show-BridgeGroup $group }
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
