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

function Test-BridgePage($view, $conversationId) {
    if ($view.Current.ControlType -ne $type::Document -or !$conversationId) { return $false }
    $url = $view.GetCurrentPropertyValue([System.Windows.Automation.ValuePattern]::ValueProperty)
    return $url -match ('^https?://127\.0\.0\.1:\d{1,5}/c/' + [regex]::Escape($conversationId) + '/?(?:[?#].*)?$')
}

function Get-BridgeViews($processId, $conversationId) {
    if (!$processId) {
        # Desktop can have several windows in one browser process. Bind to
        # the root document URL. Titles and the active window are ambiguous.
        $ids = @(Get-Process -Name Antigravity -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
        $documents = New-Object System.Windows.Automation.PropertyCondition $element::ControlTypeProperty,$type::Document
        foreach ($window in $element::RootElement.FindAll($scope::Children,[System.Windows.Automation.Condition]::TrueCondition)) {
            if ($window.Current.ProcessId -notin $ids) { continue }
            foreach ($view in $window.FindAll($scope::Descendants, $documents)) {
                if (Test-BridgePage $view $conversationId) { $view }
            }
        }
        return
    }
    $owner = New-Object System.Windows.Automation.PropertyCondition $element::ProcessIdProperty,([int]$processId)
    $active = New-Object System.Windows.Automation.PropertyCondition $element::AutomationIdProperty,'active-frame'
    foreach ($window in $element::RootElement.FindAll($scope::Children, $owner)) {
        foreach ($view in $window.FindAll($scope::Descendants, $active)) {
            if ($view.Current.ControlType -eq $type::Document -and $view.Current.Name -eq 'Antigravity') { $view }
        }
    }
}

function Get-BridgeGroup($marker) {
    if ($marker.Current.AutomationId -ne 'last' -and $marker.Current.AutomationId -notmatch '^run-model-[a-f0-9-]{36}$') { return }
    $node = $marker
    for ($i = 0; $i -lt 16; $i++) {
        $node = $walker.GetParent($node)
        if (!$node) { return }
        if ($node.Current.ControlType -ne $type::Document) { continue }
        if ($node.Current.Name -ne 'Agent Bridge') { return }
        $frame = $walker.GetParent($node)
        if ($frame.Current.ControlType -ne $type::Document -or
            $frame.Current.Name -notmatch '(?<![a-z0-9])opencode_(execute_plan|delegate)(?![a-z0-9_])') { return }
        $box = $walker.GetParent($frame)
        $group = $walker.GetParent($box)
        # A desktop card and its duration button can be siblings. During
        # streaming the heading is the only stable anchor for that reply.
        if ($desktopView) {
            $item = $frame
            for ($level = 0; $level -lt 5; $level++) {
                $sibling = $item
                for ($i = 0; $i -lt 48; $i++) {
                    $sibling = $walker.GetPreviousSibling($sibling)
                    if (!$sibling) { break }
                    $toggle = Get-BridgeToggle $sibling
                    if ($toggle) { return @{ Button=$toggle } }
                    if (Test-BridgeHeading $sibling) { return @{ Heading=$sibling; Card=$box } }
                }
                $item = $walker.GetParent($item)
                if (!$item -or $item.Current.ControlType -eq $type::Document) { break }
            }
            return
        }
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
    if ($node -and $node.Current.ControlType -eq $type::Group -and $node.Current.ClassName -eq 'relative') {
        $node = $walker.GetFirstChild($node)
    }
    if ($node -and $node.Current.ControlType -eq $type::Button -and
        ($desktopView -or $node.Current.ClassName -match '^group flex items-center .*\btabular-nums\b') -and
        $node.Current.Name -match '^(Worked for|已工作|已运行|已執行|已運行|已执行)\s*<?\d') { return $node }
}

function Test-BridgeHeading($node) {
    return $node.Current.ControlType -eq $type::Text -and
        ($node.Current.ClassName -match '\bsr-only\b' -or $node.Current.Name -match '^(智能体说|智能體說|Agent said|You said|您说|您說)$')
}

# Markdown formatting can split the ID and caption into separate texts.
# Only read this reply's text, never the contents of an embedded document.
function Get-BridgeReceiptText($node, $depth = 0) {
    if ($node.Current.ControlType -eq $type::Text) { return $node.Current.Name }
    if ($depth -ge 3 -or $node.Current.ControlType -ne $type::Group) { return }
    $child = $walker.GetFirstChild($node)
    for ($i = 0; $child -and $i -lt 16; $i++) {
        if ((Test-BridgeHeading $child) -or (Get-BridgeToggle $child)) { break }
        Get-BridgeReceiptText $child ($depth + 1)
        $child = $walker.GetNextSibling($child)
    }
}

# The app can already be unmounted when accessibility first connects.
# Look only for this receipt in the same reply, never the last duration.
function Find-BridgeReceipt($view, $ticket) {
    $condition = New-Object System.Windows.Automation.PropertyCondition $element::ControlTypeProperty,$type::Button
    $buttons = $view.FindAll($scope::Descendants, $condition)
    foreach ($candidate in $buttons) {
        if (!(Get-BridgeToggle $candidate)) { continue }
        $node = $candidate
        $text = ''
        for ($i = 0; $i -lt 32; $i++) {
            $node = $walker.GetNextSibling($node)
            if (!$node -or (Test-BridgeHeading $node) -or (Get-BridgeToggle $node)) { break }
            $text += (Get-BridgeReceiptText $node) -join ''
        }
        if ($text.Contains(('AB-' + $ticket.Substring(0,12))) -and
            $text -match '本次会话配置|确认执行|Confirm and run|Settings for this run') {
            return @{ Button=$candidate }
        }
    }
}

function Show-BridgeGroup($group, $heading, $card, $button) {
    if (!$button -and $heading) {
        # A flat VS Code frame still present in the reply cannot be
        # underneath a collapsed toggle from a different step.
        if (!$desktopView -and $card) {
            try { if ($walker.GetParent($card)) { return } }
            catch [System.Windows.Automation.ElementNotAvailableException] {}
        }
        $node = $heading
        for ($i = 0; $i -lt 48; $i++) {
            $node = $walker.GetNextSibling($node)
            if (!$node -or (Test-BridgeHeading $node)) { return }
            $button = Get-BridgeToggle $node
            if ($button) { break }
        }
    }
    if (!$button -and $group) { $button = Get-BridgeToggle $group }
    if (!$button -or !(Get-BridgeToggle $button) -or !$button.Current.IsEnabled) { return }
    # Expand is idempotent. Never click a generic button, send keys, move
    # focus, or invoke a control inside the app.
    $pattern = $null
    if ($button.TryGetCurrentPattern($expand, [ref]$pattern)) {
        if ($pattern.Current.ExpandCollapseState -eq 'Collapsed') { $pattern.Expand() }
    }
}

function Find-BridgeAnchor($view, $ticket, $marker, $model) {
    $item = $view.FindFirst($scope::Descendants, $marker)
    if (!$item) { $item = $view.FindFirst($scope::Descendants, $model) }
    if ($item) { return Get-BridgeGroup $item }
    return Find-BridgeReceipt $view $ticket
}

function Watch-BridgeCard($processId, $ticket, $conversationId) {
    $desktopView = !$processId
    if ($desktopView) {
        if (!$conversationId) { return }
        $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    }
    $marker = New-Object System.Windows.Automation.PropertyCondition $element::ClassNameProperty,('agent-bridge-' + $ticket)
    $model = New-Object System.Windows.Automation.PropertyCondition $element::AutomationIdProperty,('run-model-' + $ticket)
    $anchor = $null
    $deadline = [DateTime]::UtcNow.AddMinutes(31)
    while ([DateTime]::UtcNow -lt $deadline) {
        try {
            if ($anchor -and $desktopView -and !(Test-BridgePage $bound $conversationId)) { $anchor = $null }
            if (!$anchor) {
                foreach ($view in @(Get-BridgeViews $processId $conversationId)) {
                    $found = Find-BridgeAnchor $view $ticket $marker $model
                    if ($found) { $bound = $view; $anchor = $found; break }
                }
            }
            if ($anchor) { Show-BridgeGroup @anchor }
        } catch {
            # Chromium discards the old elements when a chat is switched,
            # including while we are traversing their parents and siblings.
            $anchor = $null
        }
        if ($anchor) { Start-Sleep -Milliseconds 200 }
        else { Start-Sleep -Milliseconds 900 }
    }
}
`;

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function watchVSCodeCard(editor, ticket) {
  if (!Number.isSafeInteger(editor) || editor < 1) return;
  return watchWindowsCard(editor, ticket, '');
}

export function watchDesktopCard(conversationId, ticket) {
  if (typeof conversationId !== 'string' || !uuid.test(conversationId)) return;
  return watchWindowsCard(0, ticket, conversationId);
}

function watchWindowsCard(editor, ticket, conversationId) {
  if (typeof ticket !== 'string' || !uuid.test(ticket)) return;
  const command = vscodeCardsScript + "\nWatch-BridgeCard " + editor + " '" + ticket + "' '" + conversationId + "'";
  try {
    const child = spawn(powershell(), [...args, command], {
      stdio: 'ignore', windowsHide: true, timeout: 32 * 60_000,
    });
    child.on('error', () => {});
    child.unref();
    return child;
  } catch { /* Accessibility support is optional and must never block a handoff. */ }
}
