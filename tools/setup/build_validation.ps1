# Build the checked-out .15 and a local, explicitly synthetic N+1 setup.
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows') { throw 'Use a disposable GitHub-hosted Windows worker only.' }
$root=(Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$dist=Join-Path $env:RUNNER_TEMP 'checked-update-out'
[void][IO.Directory]::CreateDirectory($dist)
$runtime=Join-Path $env:RUNNER_TEMP 'electron-v37.10.3-win32-x64.zip'
function Fetch-Pinned($Url,$Target,$Expected,$Bytes) {
    Invoke-WebRequest -Uri $Url -OutFile $Target
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $Target).Hash -ne $Expected -or ($Bytes -and (Get-Item -LiteralPath $Target).Length -ne $Bytes)) {throw "Pinned release bytes differ: $Target"}
}
Fetch-Pinned 'https://github.com/electron/electron/releases/download/v37.10.3/electron-v37.10.3-win32-x64.zip' $runtime 'af69b8a4326432a8bf655eb23f808dcff02bcb2555cac9667e72e943f53542e4' 0
foreach($v in '1.0.13','1.0.14'){
    $entry=@{'1.0.13'=@('9cab7df509a206ee1aaa518606322ff4a767bf9f160a2ddbc00d5dc45c8bbaf8',101670610);'1.0.14'=@('4261a9f6ccfa1ebd5d2f350c87b306c5e42e52a89c14f547abaa1b1871e2e1e0',101679664)}[$v]
    $leaf="FloatingLyrics-$v-win64-Setup.exe"
    Fetch-Pinned "https://github.com/wadsxafc/lyrics-flowing/releases/download/v$v/$leaf" (Join-Path $dist $leaf) $entry[0] $entry[1]
}
$nsis=(Get-Command makensis -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source)
if(-not $nsis){$nsis=Join-Path ([Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFilesX86)) 'NSIS\makensis.exe'}
if(-not (Test-Path -LiteralPath $nsis -PathType Leaf)){throw 'NSIS unavailable'}
function Build($Source,$Version,$Out,[bool]$Real){
    $sha=(git -C $Source rev-parse HEAD)
    if($LASTEXITCODE -ne 0 -or $sha -notmatch '^[0-9a-f]{40}$'){throw 'missing app commit'}
    if($Real -and $sha -cne $env:GITHUB_SHA){throw 'build must match the requested public GitHub commit'}
    [void][IO.Directory]::CreateDirectory($Out)
    $zip=Join-Path $Out "FloatingLyrics-$Version-win64.zip"
    [string[]]$mode=if($Real){@('--published-ref',$sha)}else{@('--local-preview')}
    python (Join-Path $Source 'tools/build-branch-portable.py') $runtime $zip @mode
    if ($LASTEXITCODE -ne 0){throw 'portable build failed'}
    $zipHash=(Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash.ToLowerInvariant()
    python (Join-Path $Source 'tools/setup/build_setup.py') $zip $Out --expected-commit $sha --expected-sha256 $zipHash --makensis $nsis
    if ($LASTEXITCODE -ne 0){throw 'NSIS setup build failed'}
}
Build $root '1.0.15' $dist $true
$next=Join-Path $env:RUNNER_TEMP 'local-v16-fixture'
git clone --local --no-hardlinks --no-checkout $root $next
if($LASTEXITCODE -ne 0){throw 'local fixture clone failed'}
git -C $next checkout --detach $env:GITHUB_SHA
if($LASTEXITCODE -ne 0){throw 'local fixture checkout failed'}
foreach($file in 'package.json','package-lock.json','tools/setup/launcher.nsi','tools/setup/installer.nsi','tools/setup/build_setup.py'){
    $f=Join-Path $next $file
    $fixtureSource=[IO.File]::ReadAllText($f).Replace('1.0.15','1.0.16')
    # The synthetic N+1 package is never uploaded. Faster compression keeps
    # feedback short without changing installed bytes or installer safety.
    if ($file -ceq 'tools/setup/installer.nsi') { $fixtureSource=$fixtureSource.Replace('SetCompressor /SOLID lzma','SetCompressor /SOLID zlib') }
    [IO.File]::WriteAllText($f,$fixtureSource,[Text.UTF8Encoding]::new($false))
}
git -C $next -c 'user.name=Isolated test fixture' -c 'user.email=fixture@localhost' commit -am 'Synthetic N+1 install fixture; NEVER publish'
if($LASTEXITCODE -ne 0){throw 'could not identify fixture revision'}
$nextOut=Join-Path $env:RUNNER_TEMP 'local-v16-output'
Build $next '1.0.16' $nextOut $false
Copy-Item -LiteralPath (Join-Path $nextOut 'FloatingLyrics-1.0.16-win64-Setup.exe') -Destination $dist
Copy-Item -LiteralPath (Join-Path $nextOut 'engine-manifest.json') -Destination (Join-Path $dist 'next-engine-manifest.json')
