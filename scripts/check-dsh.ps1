#requires -Version 7.0
# Run the installed DSH loader against only this plugin, without starting a
# server, changing a profile or granting a compatibility exemption.
param(
    [string] $Dsh = 'dsh',
    [string] $Plugin = (Split-Path -Parent $PSScriptRoot)
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath $Plugin).Path
$pkg = Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw | ConvertFrom-Json
if ($pkg.name -ne 'dsh-codex-continuity') { throw 'Unexpected plugin directory' }
$oldHome = $env:DSH_HOME
$temp = [IO.Path]::GetTempPath()
$work = Join-Path $temp ('dcc-compat-' + [guid]::NewGuid().ToString('N'))
$created = New-Item -Path $work -ItemType Directory
try {
    $env:DSH_HOME = $created.FullName
    $runtime = & $Dsh --version
    if ($LASTEXITCODE) { throw 'Could not read DSH version.' }
    $profile = Join-Path $work 'profiles/web'
    $target = Join-Path $profile 'node_modules/dsh-codex-continuity'
    New-Item -ItemType Directory -Path "$target/lib" -Force | Out-Null
    foreach ($item in 'package.json','cordis.patch.yml','lib/index.js','lib/client.js','icon.svg') {
        Copy-Item -LiteralPath (Join-Path $root $item) -Destination (Join-Path $target $item)
    }
    @{
        name = 'dsh-profile-web'
        private = $true
        dependencies = @{ 'dsh-codex-continuity' = $pkg.version }
        dsh = @{ profile = @{ bundles = @('@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', $pkg.name) } }
    } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath "$profile/package.json"
    '[]' | Set-Content -LiteralPath "$profile/cordis.yml"
    '[]' | Set-Content -LiteralPath "$profile/cordis.patch.yml"
    $config = & $Dsh --profile web --dump-config
    # A skipped plugin does not cause a nonzero exit code.
    if ($LASTEXITCODE -or @($config -match '^\s*-\s*id:\s*codex-continuity\s*$').Count -ne 1) {
        throw "DSH $runtime failed to load $($pkg.name) $($pkg.version) exactly once."
    }
    "OK: DSH $runtime accepted $($pkg.name) $($pkg.version)"
} finally {
    $env:DSH_HOME = $oldHome
    $resolved = (Resolve-Path -LiteralPath $work).Path
    if ($resolved -eq $created.FullName -and (Split-Path $resolved -Leaf) -match '^dcc-compat-[0-9a-f]{32}$' -and
        (Split-Path $resolved -Parent) -eq [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($temp))) {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
