[CmdletBinding(DefaultParameterSetName = 'Run')]
param(
    [Parameter(Mandatory = $true, ParameterSetName = 'Run')]
    [Parameter(ParameterSetName = 'List')]
    [Parameter(ParameterSetName = 'Version')]
    [string]$Workspace,

    [Parameter(Mandatory = $true, ParameterSetName = 'Run')]
    [string]$PlanFile,

    [Parameter(ParameterSetName = 'Run')]
    [ValidatePattern('^\.opencode-handoff-[0-9a-f]{32}\.md\z')]
    [string]$AttachmentName,

    [Parameter(ParameterSetName = 'Run')]
    [ValidatePattern('^[\p{L}\p{M}\p{N}._+@:-]+/[\p{L}\p{M}\p{N}._+@:/-]+(?:#[\p{L}\p{M}\p{N}._+@:-]+)?\z')]
    [string]$Model,

    [Parameter(ParameterSetName = 'Run')]
    [switch]$JsonOutput,

    [Parameter(ParameterSetName = 'Run')]
    [switch]$NoTestCode,

    [Parameter(ParameterSetName = 'Run')]
    [switch]$Planned,

    [Parameter(Mandatory = $true, ParameterSetName = 'List')]
    [switch]$ListModels,

    [Parameter(ParameterSetName = 'List')]
    [switch]$WithVariants,

    [Parameter(ParameterSetName = 'List')]
    [switch]$WithNames,

    [Parameter(Mandatory = $true, ParameterSetName = 'Version')]
    [switch]$CliVersion
)

$ErrorActionPreference = 'Stop'

# Some MCP hosts pass a minimal environment. Without PATHEXT, Windows
# PowerShell can start the CLI without capturing its output or exit code.
# Keep the host's extensions and supply the missing ones in this process only.
$extensions = @($env:PATHEXT -split ';' | Where-Object { $_ })
foreach ($extension in @('.EXE', '.CMD')) {
    if ($extension -notin $extensions) { $extensions += $extension }
}
$env:PATHEXT = $extensions -join ';'

if (-not $Workspace) {
    $Workspace = (Get-Location).ProviderPath
}
$project = Get-Item -LiteralPath $Workspace
if ($project -isnot [System.IO.DirectoryInfo]) {
    throw "Workspace must be a local directory: $Workspace"
}

# Honor a repaired PATH even when a later directory has a stale npm shim.
$openCode = $null
foreach ($entry in ($env:Path -split ';')) {
    $folder = $entry.Trim().Trim('"')
    if ($folder -notmatch '^(?:[a-zA-Z]:[\\/]|\\\\)' -or $folder.IndexOfAny([IO.Path]::GetInvalidPathChars()) -ge 0) { continue }
    foreach ($name in @('opencode.cmd', 'opencode.exe')) {
        $candidate = [System.IO.Path]::Combine($folder, $name)
        if ([System.IO.File]::Exists($candidate)) {
            $openCode = $candidate
            break
        }
    }
    if ($openCode) { break }
}
if (-not $openCode) {
    throw 'OpenCode CLI was not found on PATH. Install OpenCode or restart Antigravity after adding it to PATH.'
}

if ($ListModels -or $CliVersion) {
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    Push-Location -LiteralPath $project.FullName
    try {
        if ($CliVersion) {
            $versionText = & $openCode '--version'
            $versionCode = $LASTEXITCODE
            if ($versionCode -eq 0 -and "$versionText" -match '(?:^|\s)v?[01]\.') {
                # Some legacy CLIs can list models but cannot run an isolated task.
                $usage = & $openCode 'run' '--help' 2>$null | Out-String
                if ($LASTEXITCODE -ne 0 -or $usage -notmatch '(?:^|\s)--standalone\b') {
                    Write-Output 'UNSUPPORTED_STANDALONE'
                    exit 0
                }
            }
            Write-Output $versionText
            exit $versionCode
        }
        else {
            $models = @(& $openCode 'models')
            $models
        }
        $openCodeExitCode = $LASTEXITCODE
        if (($WithVariants -or $WithNames) -and $openCodeExitCode -eq 0 -and $models.Count) {
            # 'models' initializes the project's providers before we read their variants.
            # Never forward provider settings, request headers or other catalog metadata.
            $endpoint = '/api/model?location[directory]=' + [Uri]::EscapeDataString($project.FullName)
            try {
                $json = & $openCode 'api' 'GET' $endpoint 2>$null | Out-String
                if ($LASTEXITCODE -eq 0) {
                    $catalog = $json | ConvertFrom-Json
                    foreach ($entry in $catalog.data) {
                        $id = $entry.providerID + '/' + $entry.id
                        if (!$entry.enabled -or $models -cnotcontains $id) { continue }
                        if ($WithNames -and $entry.name -is [string]) {
                            # Keep one tab-delimited label per line, separate from runnable IDs.
                            $label = ($entry.name -replace '[\p{Cc}\p{Zl}\p{Zp}]', ' ').Trim()
                            if ($label) { $id + [char]9 + $label }
                        }
                        if (!$WithVariants) { continue }
                        foreach ($variant in $entry.variants) {
                            if ($variant.id -is [string] -and $variant.id -notmatch '[\r\n]') {
                                $id + '#' + $variant.id
                            }
                        }
                    }
                }
            } catch {
                # Older CLIs still support model selection through 'models'.
            }
        }
    }
    finally {
        Pop-Location
    }
    exit $openCodeExitCode
}

function Get-BridgeSection($Parent, [string]$Name) {
    if ($null -eq $Parent.PSObject.Properties[$Name]) {
        Add-Member -InputObject $Parent -MemberType NoteProperty -Name $Name -Value ([pscustomobject]@{})
    }
    return $Parent.PSObject.Properties[$Name].Value
}

function Set-BridgeOutputLimit([long]$Maximum) {
    # OpenCode reapplies limits from config documents AFTER model transforms.
    # Only lower those explicit limits. The task plugin handles the dynamic catalog.
    $endpoint = '/api/config?location[directory]=' + [Uri]::EscapeDataString($project.FullName)
    try {
        $json = & $openCode 'api' 'GET' $endpoint '--standalone' 2>$null | Out-String
        if ($LASTEXITCODE -ne 0) { return }
        $documents = $json | ConvertFrom-Json
    } catch {
        # Older CLIs may not expose config documents.
        return
    }
    $limits = @{}
    foreach ($document in $documents) {
        foreach ($provider in $document.info.providers.PSObject.Properties) {
            foreach ($entry in $provider.Value.models.PSObject.Properties) {
                $output = $entry.Value.limit.output
                if ($output -gt 0) {
                    if (!$limits.ContainsKey($provider.Name)) { $limits[$provider.Name] = @{} }
                    $limits[$provider.Name][$entry.Name] = $output
                }
            }
        }
    }
    $config = $null
    foreach ($provider in $limits.Keys) {
        foreach ($id in $limits[$provider].Keys) {
            if ($limits[$provider][$id] -le $Maximum) { continue }
            if (!$config) { $config = $env:OPENCODE_CONFIG_CONTENT | ConvertFrom-Json }
            $source = Get-BridgeSection (Get-BridgeSection $config 'providers') $provider
            $entry = Get-BridgeSection (Get-BridgeSection $source 'models') $id
            $limit = Get-BridgeSection $entry 'limit'
            if (!$limit.output -or $limit.output -gt $Maximum) {
                Add-Member -InputObject $limit -MemberType NoteProperty -Name output -Value $Maximum -Force
            }
        }
    }
    if ($config) { $env:OPENCODE_CONFIG_CONTENT = ConvertTo-Json -InputObject $config -Depth 100 -Compress }
}

$plan = Get-Item -LiteralPath $PlanFile
if ($plan -isnot [System.IO.FileInfo] -or $plan.Length -eq 0) {
    throw "PlanFile must be a nonempty file: $PlanFile"
}

$managedAttachment = $PSBoundParameters.ContainsKey('AttachmentName')
if (-not $managedAttachment) {
    $AttachmentName = '.opencode-handoff-' + [guid]::NewGuid().ToString('N') + '.md'
}
$attachmentPath = Join-Path $project.FullName $AttachmentName
$executionInstruction = if ($Planned) {
    'Execute the attached plan in this workspace. Use existing project checks. Reuse proven evidence for the same inputs and check; run only the authorized checks assigned to you on the final relevant version. Use project-native incremental validation when the baseline is confirmed, otherwise follow the authorized full check. Leave managed checks to the runner. Return short tagged lines for the changes, actual check outcomes and gaps; omit raw logs and source code.'
} else {
    'Before editing, check that your approach meets the attached requirements. Implement once in this workspace. Respect every restriction, including on temporary tests. Check each requirement and fix deviations within this run. Never downgrade silently.'
}
$prompt = @(
    $executionInstruction
    'Write the final report in Simplified Chinese regardless of the language of the plan or tool output.'
    'Report briefly. Use [SUCCESS] for completed execution, [CHECK] for observed checks, [WARNING] for caveats, [ERROR] for failures, and [UNCHECKED] for unverified essentials.'
    'Additionally list each standalone deliverable on a separate [FILE] line with its absolute path only. Never list temporary files.'
) -join ' '
$runArguments = @('run', '--agent', 'build', '--file', $AttachmentName)
if ($managedAttachment -or $NoTestCode) {
    # The worker must own the server and its commands to stop the entire task.
    $runArguments += '--standalone'
}
if ($Model) {
    $runArguments += @('--model', $Model)
}
if ($JsonOutput) {
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    $runArguments += @('--format', 'json')
}

Push-Location -LiteralPath $project.FullName
try {
    if (-not $managedAttachment) {
        [System.IO.File]::Copy($plan.FullName, $attachmentPath, $false)
    }
    try {
        if ($managedAttachment -and $env:AGENT_BRIDGE_OUTPUT_TOKENS) {
            Set-BridgeOutputLimit ([long]$env:AGENT_BRIDGE_OUTPUT_TOKENS)
        }
        if ($managedAttachment -and $JsonOutput) {
            # The workspace, plan, CLI and arguments are ready. Do not acknowledge before this point.
            [Console]::Out.WriteLine('{"type":"executor_ready"}')
        }
        # Supply a finite stdin stream when Antigravity captures terminal I/O.
        '' | & $openCode @runArguments $prompt
        $openCodeExitCode = $LASTEXITCODE
    }
    finally {
        if (-not $managedAttachment) {
            Remove-Item -LiteralPath $attachmentPath -ErrorAction Continue
        }
    }
}
finally {
    Pop-Location
}

exit $openCodeExitCode
