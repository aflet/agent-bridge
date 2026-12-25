[CmdletBinding()]
param([string]$Destination)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Get-ExecutorSha256([string]$FilePath) {
    $stream = [IO.File]::OpenRead($FilePath)
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try {
        return [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-', '')
    } finally {
        $algorithm.Dispose()
        $stream.Dispose()
    }
}

$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$version = (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
if (-not $Destination) { $Destination = Split-Path -Parent $root }
$Destination = (Resolve-Path -LiteralPath $Destination).Path
$target = Join-Path $Destination "Agent-Bridge-$version-安装包.zip"
$doc = 'Agent Bridge 安装与使用.md'
$overview = 'docs/plugin-overview.md'
$files = @(
    'plugin.json', 'mcp_config.json', 'hooks.json', 'assets/logo.svg',
    'bundle/server.mjs', 'bundle/worker.mjs', 'bundle/card.html', 'bundle/file-delivery-hook.mjs',
    'rules/opencode-delegation.md', 'scripts/default-routing.mjs',
    'skills/opencode-execute/SKILL.md', 'skills/bridge-session/SKILL.md',
    'skills/opencode-execute/scripts/run-opencode.ps1',
    'skills/opencode-execute/guard/index.js', 'skills/opencode-execute/guard/test-writes.mjs',
    'skills/opencode-execute/guard/dsh.mjs',
    $doc, 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.txt'
)
$token = [guid]::NewGuid().ToString('N')
$staging = Join-Path $Destination ".opencode-$token.zip"
$check = Join-Path ([System.IO.Path]::GetTempPath()) "opencode-package-$token"
$priorPlugin = $env:OPENCODE_TEST_PLUGIN
Push-Location -LiteralPath $root
try {
    $zip = [IO.Compression.ZipFile]::Open($staging, [IO.Compression.ZipArchiveMode]::Create, [Text.Encoding]::UTF8)
    try {
        foreach ($name in $files) {
            $source = if ($name -eq 'README.md') { $overview } else { $name }
            $null = [IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
                $zip, (Join-Path $root $source), "opencode-executor/$name", [IO.Compression.CompressionLevel]::Optimal)
        }
    } finally {
        $zip.Dispose()
    }

    [IO.Compression.ZipFile]::ExtractToDirectory($staging, $check, [Text.Encoding]::UTF8)
    $env:OPENCODE_TEST_PLUGIN = Join-Path $check 'opencode-executor'
    foreach ($name in $files) {
        $source = if ($name -eq 'README.md') { $overview } else { $name }
        $original = Get-ExecutorSha256 (Join-Path $root $source)
        $unpacked = Get-ExecutorSha256 (Join-Path $env:OPENCODE_TEST_PLUGIN $name)
        if ($original -ne $unpacked) { throw "ZIP content mismatch: $name" }
    }
    if (Get-Command -Name agy -CommandType Application -ErrorAction SilentlyContinue) {
        agy plugin validate $env:OPENCODE_TEST_PLUGIN --strict
        if ($LASTEXITCODE -ne 0) { throw 'Antigravity plugin validation failed.' }
    } else {
        Write-Warning 'agy was not found. Skipping host-specific validation.'
    }
    Write-Output 'Running tests against the extracted installation package...'
    npm.cmd test
    if ($LASTEXITCODE -ne 0) { throw 'Installation package tests failed.' }
    if ([IO.File]::Exists($target)) {
        [IO.File]::Replace($staging, $target, "$staging.previous")
        Remove-Item -LiteralPath "$staging.previous" -Force
    } else {
        [IO.File]::Move($staging, $target)
    }
    Write-Output "Created $target"
    Write-Output ("SHA256 " + (Get-ExecutorSha256 $target))
} finally {
    $env:OPENCODE_TEST_PLUGIN = $priorPlugin
    Pop-Location
    if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Force }
    if (Test-Path -LiteralPath $check) {
        $resolved = (Resolve-Path -LiteralPath $check).Path
        $expected = [IO.Path]::GetFullPath((Join-Path ([IO.Path]::GetTempPath()) "opencode-package-$token"))
        if ($resolved -eq $expected -and $token -match '^[a-f0-9]{32}$') {
            Remove-Item -LiteralPath $resolved -Recurse -Force
        }
    }
}
