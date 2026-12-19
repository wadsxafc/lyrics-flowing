[CmdletBinding()]param([string]$Setup,[switch]$Worker,[string]$Stage)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$oldHash='4261a9f6ccfa1ebd5d2f350c87b306c5e42e52a89c14f547abaa1b1871e2e1e0'
function Need([bool]$ok,[string]$why){if(-not $ok){throw $why}}
function Sha([string]$p){(Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant()}
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
$admin=([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if($Worker){
    Need ([IO.Path]::GetFullPath($Stage).StartsWith(($env:PUBLIC.TrimEnd('\')+'\fici-shell-probe-'),[StringComparison]::OrdinalIgnoreCase)) 'Unknown disposable stage.'
    $dst=Join-Path $Stage 'result'
    $bootstrap=Join-Path $dst 'bootstrap.txt'
    function Boot([string]$line){[IO.File]::AppendAllText($bootstrap,($line+[Environment]::NewLine),[Text.UTF8Encoding]::new($false))}
    try {
    Boot ('entered disposable worker; userInteractive='+[Environment]::UserInteractive+'; session='+(Get-Process -Id $PID).SessionId)
    Need ((-not $admin) -and $identity.Name.Split('\')[-1] -match '^ficishell[0-9a-f]{8}$') 'Only the disposable standard account can run this worker.'
    $profileHome=[Environment]::GetFolderPath('UserProfile')
    $local=[Environment]::GetFolderPath('LocalApplicationData')
    Need ((Split-Path $profileHome -Leaf) -match '^ficishell[0-9a-f]{8}(?:[.-].*)?$' -and $local.StartsWith(($profileHome.TrimEnd('\')+'\'),[StringComparison]::OrdinalIgnoreCase)) 'Not the disposable Known Folder.'
    Boot 'disposable Known Folder verified'
    $runtimePath=Join-Path $Stage 'runtime.json'
    $native=Get-Content -LiteralPath $runtimePath -Raw | ConvertFrom-Json
    Boot 'read fixed fixture runtime paths'
    Need ((Test-Path -LiteralPath $native.node -PathType Leaf) -and (Test-Path -LiteralPath $native.pwsh -PathType Leaf)) 'Node or PowerShell path is not readable by the disposable account.'
    $who= & (Join-Path ([Environment]::SystemDirectory) 'whoami.exe')
    Need ($LASTEXITCODE -eq 0 -and $who.Split('\')[-1] -ceq $identity.Name.Split('\')[-1]) 'Native whoami did not run in the expected account.'
    Boot 'native whoami verified'
    $small= & $native.node -e "process.stdout.write('node-hello '+process.platform+' '+process.arch+' stdout')"
    Need ($LASTEXITCODE -eq 0 -and $small -ceq 'node-hello win32 x64 stdout') 'Node hello failed or ran under an unexpected architecture.'
    Boot $small
    $source=Join-Path $Stage 'official.exe'
    Need ((Sha $source) -ceq $oldHash) 'Published package hash does not match.'
    Boot 'official v1.0.14 reference verified in worker'
    $cmd=$null
    $cmdArgs=$null
    foreach($c in @(
        @{p=(Join-Path ([Environment]::SystemDirectory) 'cmd.exe'); a='/d /c exit 0'},
        @{p=(Join-Path ([Environment]::SystemDirectory) 'where.exe'); a='/?'},
        @{p=$native.pwsh; a='-NoLogo -NoProfile -NonInteractive -Command exit 0'}
    )){
        if(-not (Test-Path -LiteralPath $c.p -PathType Leaf)){continue}
        try {
            $sig=Get-AuthenticodeSignature -LiteralPath $c.p
            Boot ('approved signed-control candidate '+(Split-Path $c.p -Leaf)+': '+$sig.Status)
            if($sig.Status -eq 'Valid' -and $sig.SignerCertificate -and $sig.SignerCertificate.Subject -match 'Microsoft'){
                $cmd=$c.p;$cmdArgs=$c.a;break
            }
        } catch {Boot ('signed-control query failed: '+$_.Exception.GetType().Name)}
    }
    $arp='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\FiciFloatingLyrics'
    Need (-not (Test-Path -LiteralPath $arp)) 'The standard test account is not fresh.'
    $broker=Join-Path $dst 'broker.ps1'
    @'
[CmdletBinding()]param([Parameter(Mandatory)][string]$CaseDir)
$ErrorActionPreference='Stop'
$utf8=[Text.UTF8Encoding]::new($false)
function Phase([string]$name,[hashtable]$values=@{}){
    $row=@{time=[DateTime]::UtcNow.ToString('o');phase=$name}
    foreach($k in $values.Keys){$row[$k]=$values[$k]}
    [IO.File]::AppendAllText((Join-Path $CaseDir 'broker.jsonl'),(($row|ConvertTo-Json -Compress)+[Environment]::NewLine),$utf8)
}
try {
    Phase 'entered' @{interactive=[Environment]::UserInteractive;session=(Get-Process -Id $PID).SessionId}
    $case=Get-Content -LiteralPath (Join-Path $CaseDir 'config.json') -Raw|ConvertFrom-Json
    $name=if($case.kind -ceq 'signed-control'){'signed-control.exe'}elseif($case.kind -ceq 'official-v1.0.14'){'official.exe'}else{throw 'Unknown diagnostic case.'}
    $target=Join-Path $CaseDir $name
    if((Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash -ine $case.sha){throw 'Digest check failed.'}
    if((Get-Content -LiteralPath $target -Stream Zone.Identifier -Raw) -notmatch '(?m)^ZoneId=3\r?$'){throw 'Missing MOTW; did not invoke the shell.'}
    Phase 'verified-hash-and-zone' @{zone=3}
    $start=[Diagnostics.ProcessStartInfo]::new()
    $start.FileName=$target; $start.UseShellExecute=$true; $start.Verb='open'; $start.ErrorDialog=$true
    $start.WorkingDirectory=$CaseDir
    # /S only disables the NSIS test wizard. Do not disable Windows attachment,
    # reputation, signer or consent checks and do not respond to any OS prompt.
    $start.Arguments=if($case.kind -ceq 'signed-control'){
        if($case.args -cnotin @('/d /c exit 0','/?','-NoLogo -NoProfile -NonInteractive -Command exit 0')){throw 'Unapproved diagnostic argument.'}
        $case.args
    }else{'/S'}
    Phase 'before-Windows-shell'
    $p=[Diagnostics.Process]::Start($start)
    if($null -eq $p){throw 'Windows Shell returned no process handle.'}
    Phase 'after-Windows-shell' @{pid=$p.Id}
    if(-not $p.WaitForExit(45000)){Phase 'process-did-not-exit';return 2}
    Phase 'target-exited' @{code=$p.ExitCode}
    if($case.kind -ceq 'official-v1.0.14'){
        $a=Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\FiciFloatingLyrics' -ErrorAction SilentlyContinue
        $v=if($a){$a.DisplayVersion}else{'absent'}
        Phase 'verified-installation-registration' @{version=$v}
    }
    return $p.ExitCode
} catch {
    $hr=$_.Exception.HResult
    $inner=$_.Exception.InnerException
    $numeric=if($inner -is [ComponentModel.Win32Exception]){$inner.NativeErrorCode}elseif($_.Exception -is [ComponentModel.Win32Exception]){$_.Exception.NativeErrorCode}else{$null}
    Phase 'exception' @{type=$_.Exception.GetType().Name;hresult=$hr;win32=$numeric}
    return 1
}
'@ | Set-Content -LiteralPath $broker -Encoding utf8NoBOM
    foreach($kind in @('signed-control','official-v1.0.14')){
        if($kind -ceq 'signed-control' -and -not $cmd){Boot 'No signed control could be confirmed; official package probe still runs.';continue}
        Boot ('starting case '+$kind)
        $case=Join-Path $dst $kind; [void][IO.Directory]::CreateDirectory($case)
        if($kind -ceq 'signed-control'){$original=$cmd; $hostUrl='https://www.microsoft.com/windows/';$name='signed-control.exe'}
        else{$original=$source;$hostUrl='https://github.com/wadsxafc/lyrics-flowing/releases/download/v1.0.14/FloatingLyrics-1.0.14-win64-Setup.exe';$name='official.exe'}
        $target=Join-Path $case $name
        [IO.File]::Copy($original,$target)
        Set-Content -LiteralPath $target -Stream Zone.Identifier -Value @('[ZoneTransfer]','ZoneId=3',('HostUrl='+$hostUrl)) -Encoding utf8NoBOM
        Boot ('retained ZoneId=3 for '+$kind)
        @{kind=$kind;sha=(Sha $original);args=$cmdArgs}|ConvertTo-Json -Compress|Set-Content -LiteralPath (Join-Path $case 'config.json') -Encoding utf8NoBOM
        Boot ('invoking fixed broker directly in the disposable PowerShell session: '+$kind)
        $code=& $broker -CaseDir $case
        [IO.File]::WriteAllText((Join-Path $case 'direct-exit.txt'),[string]$code)
        Boot ('returned from the direct broker for '+$kind+': '+$code)
    }
    exit 0
    } catch {
        Boot ('worker exception: '+$_.Exception.GetType().Name+' at script line '+$_.InvocationInfo.ScriptLineNumber+': '+$_.Exception.Message)
        exit 1
    }
}
Need ($admin -and $env:GITHUB_ACTIONS -eq 'true' -and $env:RUNNER_ENVIRONMENT -eq 'github-hosted' -and $env:GITHUB_REPOSITORY -ceq 'wadsxafc/lyrics-flowing' -and $env:GITHUB_REF -ceq 'refs/heads/candidate/windows-shell-probe') 'Run only on the authorized diagnostic branch and a hosted Windows runner.'
Need ((Sha $Setup) -ceq $oldHash -and (Get-Item -LiteralPath $Setup).Length -eq 101679664) 'The public Setup reference failed verification.'
$ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot 'test_upgrade_windows.ps1'),[ref]$null,[ref]$null)
$isolated=$ast.Find({param($x) $x -is [Management.Automation.Language.FunctionDefinitionAst] -and $x.Name -ceq 'Invoke-WithoutInheritedProfile'},$true)
Need ($null -ne $isolated) 'Cannot find the committed disposable user runner.'
$nativeSource=$isolated.Extent.Text
Need (([regex]::Matches($nativeSource,'540000')).Count -eq 1) 'Unexpected reusable helper timeout.'
# Keep the same standard-user logon API; provide a short wait for this small probe.
. ([ScriptBlock]::Create($nativeSource.Replace('540000','115000')))
$user='ficishell'+[guid]::NewGuid().ToString('N').Substring(0,8)
$account=$env:COMPUTERNAME+'\'+$user
$Stage=Join-Path $env:PUBLIC ('fici-shell-probe-'+[guid]::NewGuid().ToString('N'))
$results=Join-Path $Stage 'result'; [void][IO.Directory]::CreateDirectory($results)
Copy-Item -LiteralPath $Setup -Destination (Join-Path $Stage 'official.exe')
$workingScript=Join-Path $Stage 'worker.ps1'
Copy-Item -LiteralPath $PSCommandPath -Destination $workingScript
$pwsh=(Get-Process -Id $PID).Path
@{node=(Get-Command node.exe -CommandType Application | Select-Object -First 1).Source;pwsh=$pwsh}|ConvertTo-Json -Compress|Set-Content -LiteralPath (Join-Path $Stage 'runtime.json') -Encoding utf8NoBOM
$password=ConvertTo-SecureString ('F!9a'+[guid]::NewGuid().ToString('N')) -AsPlainText -Force
$null=New-LocalUser -Name $user -Password $password -AccountNeverExpires -UserMayNotChangePassword
try {
    & icacls.exe $Stage /grant ($account+':(OI)(CI)RX')|Out-Null
    Need ($LASTEXITCODE -eq 0) 'Could not grant fixture access.'
    & icacls.exe $results /grant ($account+':(OI)(CI)M')|Out-Null
    Need ($LASTEXITCODE -eq 0) 'Could not grant evidence access.'
    $argsForWorker=@('-NoLogo','-NoProfile','-NonInteractive','-File',('"'+$workingScript+'"'),'-Worker','-Stage',('"'+$Stage+'"'))
    $workerExit=1
    try {$workerExit=Invoke-WithoutInheritedProfile $pwsh $argsForWorker $Stage $user $password}
    catch {'Standard-account runner ended before completion: '+$_.Exception.GetType().Name}
    # The partial phase log must be visible even if the native call never returns.
    'Windows Shell probe: standard-account bootstrap'
    $bootstrap=Join-Path $results 'bootstrap.txt'
    if(Test-Path -LiteralPath $bootstrap){Get-Content -LiteralPath $bootstrap -Tail 30}else{'Absent: bootstrap.txt'}
    'Windows Shell probe: worker exit '+$workerExit
    foreach($kind in @('signed-control','official-v1.0.14')){
        "Windows Shell probe: $kind"
        $case=Join-Path $results $kind
        foreach($log in @('broker.jsonl','direct-exit.txt')){
            $file=Join-Path $case $log
            if(Test-Path -LiteralPath $file){Get-Content -LiteralPath $file -Tail 30}
            else{"Absent: $log"}
        }
    }
    Need ($workerExit -eq 0) 'The disposable worker failed before finishing the diagnostic.'
    $official=Join-Path (Join-Path $results 'official-v1.0.14') 'broker.jsonl'
    Need (Test-Path -LiteralPath $official -PathType Leaf) 'No direct Windows broker stages were recorded.'
    $rows=@(Get-Content -LiteralPath $official | ForEach-Object { $_ | ConvertFrom-Json })
    $registered=@($rows | Where-Object {$_.phase -ceq 'verified-installation-registration' -and $_.version -ceq '1.0.14'})
    $closed=@($rows | Where-Object {$_.phase -ceq 'target-exited' -and $_.code -eq 0})
    Need ($registered.Count -eq 1 -and $closed.Count -eq 1) 'The marked package did not complete ordinary Windows Shell and native registration.'

}
finally {Remove-LocalUser -Name $user -ErrorAction SilentlyContinue}
