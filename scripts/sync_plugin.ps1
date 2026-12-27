param(
    [ValidateSet('ToRepo', 'ToLocal')]
    [string]$Direction = 'ToRepo',
    [switch]$SkipHook
)

$ErrorActionPreference = 'Stop'

$RepoPlugin = Join-Path (Split-Path -Parent $PSScriptRoot) 'plugins\tailscale-bridge'
$ConfigRoot = Join-Path $env:USERPROFILE '.gemini\config'
$LocalPlugin = Join-Path $ConfigRoot 'plugins\tailscale-bridge'

$SourceFiles = @(
    'plugin.json',
    'mcp_config.json',
    'hooks.json',
    'policy.json',
    'assets\logo.svg',
    'bin\agy_orchestrator.mjs',
    'bin\agy_power.mjs',
    'bin\agy_tools.mjs',
    'bin\gemini_browser.mjs',
    'bin\server.mjs',
    'bin\sync_context_hook.mjs',
    'bin\win_ctl.ps1'
)

$SrcRoot = if ($Direction -eq 'ToRepo') { $LocalPlugin } else { $RepoPlugin }
$DstRoot = if ($Direction -eq 'ToRepo') { $RepoPlugin } else { $LocalPlugin }

if (-not (Test-Path $SrcRoot)) {
    throw "Source directory not found: $SrcRoot"
}

$Copied = 0
foreach ($rel in $SourceFiles) {
    $src = Join-Path $SrcRoot $rel
    $dst = Join-Path $DstRoot $rel
    if (-not (Test-Path $src)) {
        Write-Warning "Skipping missing file: $src"
        continue
    }
    $dstDir = Split-Path -Parent $dst
    if (-not (Test-Path $dstDir)) {
        New-Item -ItemType Directory -Path $dstDir -Force | Out-Null
    }
    Copy-Item -Path $src -Destination $dst -Force
    $Copied++
}

Write-Host "Synced $Copied files ($Direction): $SrcRoot -> $DstRoot"

if ($Direction -eq 'ToLocal' -and -not $SkipHook) {
    $HooksFile = Join-Path $ConfigRoot 'hooks.json'
    $HookScript = Join-Path $LocalPlugin 'bin\sync_context_hook.mjs'
    $HooksObj = [ordered]@{}

    if (Test-Path $HooksFile) {
        $raw = Get-Content -Path $HooksFile -Raw -Encoding UTF8
        if ($raw -and $raw.Trim()) {
            $parsed = $raw | ConvertFrom-Json
            foreach ($prop in $parsed.PSObject.Properties) {
                $HooksObj[$prop.Name] = $prop.Value
            }
        }
    }

    $HooksObj['gemini-web-context-sync'] = [ordered]@{
        PreInvocation = @(
            [ordered]@{
                type    = 'command'
                command = "node `"$HookScript`""
                timeout = 5
            }
        )
    }

    if (-not (Test-Path $ConfigRoot)) {
        New-Item -ItemType Directory -Path $ConfigRoot -Force | Out-Null
    }
    $json = $HooksObj | ConvertTo-Json -Depth 10
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($HooksFile, $json + "`n", $utf8NoBom)
    Write-Host "Updated PreInvocation hook: $HooksFile -> $HookScript"
}
