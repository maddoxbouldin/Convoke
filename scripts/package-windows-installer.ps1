$ErrorActionPreference = 'Stop'

$project = Split-Path -Parent $PSScriptRoot
$compiler = $env:CONVOKE_ISCC
if (!$compiler) {
    $compiler = @(
        (Join-Path $env:LOCALAPPDATA 'Programs/Inno Setup 6/ISCC.exe')
        (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6/ISCC.exe')
    ) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
}
if (!$compiler) { throw 'Install Inno Setup 6 or set CONVOKE_ISCC to its compiler path.' }

$version = (Get-Content -LiteralPath (Join-Path $project 'package.json') -Raw | ConvertFrom-Json).version
$output = Join-Path $project 'release/installers'
New-Item -ItemType Directory -Path $output -Force | Out-Null

$packageOutput = & node (Join-Path $PSScriptRoot 'package-windows.cjs') --installer
if ($LASTEXITCODE -ne 0) { throw 'Convoke packaging failed.' }
$executable = $packageOutput | Select-Object -Last 1
$staged = Split-Path -Parent $executable
$architecture = Split-Path -Leaf $staged
$arch = $architecture -replace '^Convoke-win32-', ''
if ($arch -eq 'x64') { $target = 'x64compatible' }
elseif ($arch -eq 'arm64') { $target = 'arm64' }
else { throw "Unexpected package architecture $architecture." }
if (!(Test-Path -LiteralPath $executable -PathType Leaf) -or (Test-Path -LiteralPath (Join-Path $staged '.convoke-portable'))) {
    throw 'Expected a packaged app without a portable workspace marker.'
}

# Keep the manifest outside the packaged app. Include native helpers as well as
# Electron so upgrades do not replace identical DLLs held by other processes.
$manifest = Join-Path (Split-Path -Parent $staged) 'binaries.iss'
Get-ChildItem -LiteralPath $staged -Recurse -File |
    Where-Object Extension -In '.exe','.dll','.node','.asar' |
    ForEach-Object {
        $relative = $_.FullName.Substring($staged.Length + 1).Replace("'", "''")
        "  PlanBinary('$relative', '$((Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash)');"
    } | Set-Content -LiteralPath $manifest -Encoding UTF8
& $compiler "/DConvokeSource=$staged" "/DConvokeManifest=$manifest" "/DConvokeVersion=$version" "/DConvokeArchitecture=$target" "/DConvokeArchName=$arch" "/O$output" (Join-Path $PSScriptRoot 'convoke-installer.iss')
if ($LASTEXITCODE -ne 0) { throw 'Convoke installer compilation failed.' }
Get-Item -LiteralPath (Join-Path $output "Convoke-$version-Windows-$arch-Setup.exe") | Select-Object -ExpandProperty FullName
