# Read-only discovery for the model picker and diagnostics. Tasks use the ACP SDK.
[CmdletBinding()]
param(
    [string]$Workspace,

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
    foreach ($name in @('opencode.exe', 'opencode.cmd')) {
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
            if ($versionCode -eq 0) {
                $usage = & $openCode 'acp' '--help' 2>$null | Out-String
                if ($LASTEXITCODE -ne 0 -or $usage -notmatch '(?:^|\s)acp\b|Agent Client Protocol') {
                    Write-Output 'UNSUPPORTED_ACP'
                    exit 0
                }
            }
            Write-Output $versionText
            exit $versionCode
        }
        # Both reads must use the same OpenCode service. Separate --standalone
        # processes discard the providers initialized by 'models', leaving the
        # next /api/model snapshot empty on a cold start.
        $models = @(& $openCode 'models')
        $openCodeExitCode = $LASTEXITCODE
        $models
        if (($WithVariants -or $WithNames) -and $openCodeExitCode -eq 0 -and $models.Count) {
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
