#requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$electronDist = Join-Path $root 'node_modules\electron\dist'
$exeSource = Join-Path $electronDist 'electron.exe'
$python = Join-Path $root 'runtime\python\python.exe'
$icon = Join-Path $root 'assets\icon.ico'
$rcedit = Join-Path $root 'tools\vendor\rcedit-x64.exe'
$launcherSource = Join-Path $root 'tools\launcher\Launcher.cs'
$appName = '浮词'
$package = Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw | ConvertFrom-Json
$version = [string]$package.version
# Win32 FileVersion resource is numeric; the archive and Node manifest carry the prerelease identifier.
$numeric = ($version -split '[-+]')[0]
if ($numeric -notmatch '^\d+\.\d+\.\d+$') { throw "无效版本：$version" }
$peVersion = "$numeric.0"
$distRoot = Join-Path $root 'dist'
$dest = Join-Path $distRoot $appName
$zip = Join-Path $distRoot ("{0}-{1}-win64.zip" -f $appName, $version)

foreach ($required in @($exeSource, $python, $icon, $launcherSource)) {
    if (-not (Test-Path -LiteralPath $required)) {
        throw "缺少打包所需文件：$required"
    }
}

if (-not (Test-Path -LiteralPath $distRoot)) {
    New-Item -ItemType Directory -Path $distRoot -Force | Out-Null
}
if (Test-Path -LiteralPath $dest) {
    Remove-Item -LiteralPath $dest -Recurse -Force
}
if (Test-Path -LiteralPath $zip) {
    Remove-Item -LiteralPath $zip -Force
}

Write-Host '复制 Electron 运行时…'
Copy-Item -LiteralPath $electronDist -Destination $dest -Recurse -Force
$coreExe = Join-Path $dest "$appName-app.exe"
$launcherExe = Join-Path $dest "$appName.exe"
Rename-Item -LiteralPath (Join-Path $dest 'electron.exe') -NewName "$appName-app.exe"
# Build the maintained launcher, not a stale binary with different behavior.
Add-Type -Path $launcherSource -OutputAssembly $launcherExe -OutputType WindowsApplication

# Keep the UI languages most users need; Chromium falls back to en-US.
$locales = Join-Path $dest 'locales'
if (Test-Path -LiteralPath $locales) {
    Get-ChildItem -LiteralPath $locales -Filter '*.pak' | Where-Object {
        $_.Name -notin @('zh-CN.pak', 'zh-TW.pak', 'en-US.pak')
    } | Remove-Item -Force
}

$defaultApp = Join-Path $dest 'resources\default_app.asar'
if (Test-Path -LiteralPath $defaultApp) {
    Remove-Item -LiteralPath $defaultApp -Force
}

Write-Host '复制应用文件…'
$appDir = Join-Path $dest 'resources\app'
New-Item -ItemType Directory -Path $appDir -Force | Out-Null

foreach ($file in @('main.js', 'preload.js', 'package.json', 'README.md', 'LICENSE')) {
    Copy-Item -LiteralPath (Join-Path $root $file) -Destination (Join-Path $appDir $file) -Force
}
foreach ($dir in @('src', 'assets', 'backend', 'runtime')) {
    Copy-Item -LiteralPath (Join-Path $root $dir) -Destination (Join-Path $appDir $dir) -Recurse -Force
}
if (Test-Path -LiteralPath (Join-Path $root 'docs')) {
    Copy-Item -LiteralPath (Join-Path $root 'docs') -Destination (Join-Path $appDir 'docs') -Recurse -Force
}

# Development-only files must not ship inside the application package.
Get-ChildItem -LiteralPath (Join-Path $appDir 'backend') -File -Filter 'test_*.py' -ErrorAction SilentlyContinue | Remove-Item -Force
Get-ChildItem -LiteralPath (Join-Path $appDir 'backend') -Directory -Filter '__pycache__' -Recurse -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force
$refs = Join-Path $appDir 'assets\refs'
if (Test-Path -LiteralPath $refs) { Remove-Item -LiteralPath $refs -Recurse -Force }
$embedZip = Join-Path $appDir 'runtime\python-embed.zip'
if (Test-Path -LiteralPath $embedZip) { Remove-Item -LiteralPath $embedZip -Force }

# Also make the user guide and previews easy to find next to the exe.
Copy-Item -LiteralPath (Join-Path $root 'README.md') -Destination (Join-Path $dest '使用说明.md') -Force
if (Test-Path -LiteralPath (Join-Path $root 'docs')) {
    Copy-Item -LiteralPath (Join-Path $root 'docs') -Destination (Join-Path $dest 'docs') -Recurse -Force
}

if (Test-Path -LiteralPath $rcedit) {
    Write-Host '写入图标和版本信息…'
    & $rcedit $coreExe `
        --set-icon $icon `
        --set-file-version $peVersion `
        --set-product-version $peVersion `
        --set-version-string 'ProductName' $appName `
        --set-version-string 'FileDescription' '浮词 · 酷狗音乐歌词窗核心' `
        --set-version-string 'CompanyName' '浮词' `
        --set-version-string 'LegalCopyright' '个人使用' `
        --set-version-string 'OriginalFilename' "$appName-app.exe" `
        --set-version-string 'InternalName' 'fici-lyric-window'
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "核心 exe 的版本信息写入返回 $LASTEXITCODE；应用仍可运行。"
    }
    & $rcedit $launcherExe `
        --set-icon $icon `
        --set-file-version $peVersion `
        --set-product-version $peVersion `
        --set-version-string 'ProductName' $appName `
        --set-version-string 'FileDescription' '浮词启动器' `
        --set-version-string 'CompanyName' '浮词' `
        --set-version-string 'LegalCopyright' '个人使用' `
        --set-version-string 'OriginalFilename' "$appName.exe" `
        --set-version-string 'InternalName' 'fici-launcher'
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "启动器的版本信息写入返回 $LASTEXITCODE；应用仍可运行。"
    }
} else {
    Write-Warning '未找到 tools\vendor\rcedit-x64.exe，跳过 exe 图标写入。'
}

Write-Host '创建压缩包…'
Compress-Archive -Path (Join-Path $dest '*') -DestinationPath $zip -CompressionLevel Optimal -Force

$files = Get-ChildItem -LiteralPath $dest -Recurse -File
$sizeMb = [math]::Round((($files | Measure-Object -Property Length -Sum).Sum / 1MB), 1)
$zipMb = [math]::Round(((Get-Item -LiteralPath $zip).Length / 1MB), 1)
Write-Host "完成：$dest（$sizeMb MB，$($files.Count) 个文件）"
Write-Host "压缩包：$zip（$zipMb MB）"
