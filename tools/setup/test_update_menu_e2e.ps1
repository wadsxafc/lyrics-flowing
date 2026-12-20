[CmdletBinding()]param(
 [Parameter(Mandatory)][string]$Dist,
 [string]$FromVersion='1.0.15',
 [string]$NextVersion='1.0.16',
 [string]$EvidenceDirectory
)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
function Need([bool]$ok,[string]$why){if(-not $ok){throw $why}}
function Until([scriptblock]$check,[int]$ms,[string]$why){$end=[datetime]::UtcNow.AddMilliseconds($ms);do{if(& $check){return};Start-Sleep -Milliseconds 180}while([datetime]::UtcNow -lt $end);throw $why}
function ProbeProcesses([string]$engine){@(Get-CimInstance Win32_Process -Filter "Name = 'FloatingLyrics.exe'"|Where-Object {$_.ExecutablePath -eq $engine})}
function Sha($p){(Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant()}
$who=[Security.Principal.WindowsIdentity]::GetCurrent();$me=$who.Name.Split('\')[-1]
Need ($me -match '^ficiqa[0-9a-f]{8}$') 'Only an already-provisioned disposable QA account is supported.'
Need (-not ([Security.Principal.WindowsPrincipal]::new($who)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) 'This E2E requires standard-user rights.'
Need (($FromVersion -match '^\d+\.\d+\.\d+$') -and ($NextVersion -match '^\d+\.\d+\.\d+$') -and ([version]$NextVersion -gt [version]$FromVersion)) 'Invalid fixture versions.'
$local=[Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
$profileHome=[Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)
Need ((Split-Path $profileHome -Leaf) -match '^ficiqa[0-9a-f]{8}(?:[.-].*)?$' -and $local.StartsWith(($profileHome.TrimEnd('\')+'\'),[StringComparison]::OrdinalIgnoreCase)) 'Not a disposable Known Folder.'
$root=Join-Path $local 'Programs\FloatingLyrics'; $profile=Join-Path $local 'FloatingLyrics-Branch-20261219'; $engine=Join-Path $root 'engine\FloatingLyrics.exe'; $launcher=Join-Path $root 'FloatingLyrics.exe'
$arp='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\FiciFloatingLyrics'
$pack=Join-Path $root 'engine\resources\app\package.json'
$reg=Get-ItemProperty -LiteralPath $arp
Need (($reg.DisplayVersion -ceq $FromVersion) -and ($reg.InstallLocation -eq $root) -and ((Get-Content -LiteralPath $pack -Raw|ConvertFrom-Json).version -ceq $FromVersion)) 'The base per-user application is not installed.'
Need ((@(ProbeProcesses $engine)).Count -eq 0) 'Prior fixture engine is still running.'
$asset=Join-Path $Dist ("FloatingLyrics-"+$NextVersion+"-win64-Setup.exe");$manifest=Get-Content -LiteralPath (Join-Path $Dist 'next-engine-manifest.json') -Raw | ConvertFrom-Json
$hash=Sha $asset; Need ($manifest.setupSHA256 -ieq $hash) 'Synthetic next package must match its separate CI manifest.'
$state=if($EvidenceDirectory){$EvidenceDirectory}else{Join-Path ([IO.Path]::GetTempPath()) ('floating-menu-e2e-'+[guid]::NewGuid().ToString('n'))}
Need (-not (Test-Path -LiteralPath $state)) 'Forward bridge requires a fresh evidence directory.'
[void][IO.Directory]::CreateDirectory($state)
# Use the same original standard-user process and desktop as before. Only the
# Shell/open call may block on Windows UI; put its wait on a bounded QA channel.
# An expired request fails the test, never dismisses a prompt or retries.
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Threading;
using System.Threading.Tasks;

public static class QAFloatingShellOpen {
    public static Process Open(ProcessStartInfo options, int milliseconds) {
        var request = new TaskCompletionSource<Process>(TaskCreationOptions.RunContinuationsAsynchronously);
        var shell = new Thread(() => {
            try { request.SetResult(Process.Start(options)); }
            catch (Exception error) { request.SetException(error); }
        }) { IsBackground = true };
        shell.SetApartmentState(ApartmentState.STA);
        shell.Start();
        return WaitForAcknowledgement(request.Task, milliseconds);
    }

    public static Process WaitForAcknowledgement(Task<Process> pending, int milliseconds) {
        try { return pending.WaitAsync(TimeSpan.FromMilliseconds(milliseconds)).GetAwaiter().GetResult(); }
        catch (TimeoutException) {
            // Release only a late handle, never close the setup program or its UI.
            _ = pending.ContinueWith(result => {
                if (result.IsCompletedSuccessfully) result.Result?.Dispose();
                else if (result.IsFaulted) _ = result.Exception;
            }, TaskScheduler.Default);
            throw;
        }
    }
}
'@
$jsFile=Join-Path $state 'drive.cjs';$broker=Join-Path $state 'normal-shell-open.ps1';$config=Join-Path $state 'config.json'
@'
'use strict';
// Executed by the *installed* v1.0.15 Electron engine, in Node mode, in disposable Windows CI.
// Test adapters: GitHub is replayed from the pinned local CI package; modal user choice is simulated.
const fs=require('node:fs'), f=require('node:fs/promises'), p=require('node:path'), assert=require('node:assert/strict');
const {EventEmitter}=require('node:events'), {Readable}=require('node:stream');
const cfg=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
const stateDir=cfg.stateDir, time=()=>new Date().toISOString(), sleep=ms=>new Promise(r=>setTimeout(r,ms));
const trace=(stage,extra={})=>fs.appendFileSync(p.join(stateDir,'trace.jsonl'),JSON.stringify({time:time(),stage,...extra})+'\n');
async function wait(check,millis,why){const until=Date.now()+millis;do{const ans=await check();if(ans)return ans;await sleep(100);}while(Date.now()<until);throw Error(why);}
const appPath=p.join(p.dirname(process.execPath),'resources','app'), from=require(p.join(appPath,'package.json')).version;
const {attachUpdater}=require(p.join(appPath,'backend','update-menu'));
const {ENDPOINT,ORIGIN,redirects}=require(p.join(appPath,'backend','verified-update'));
const to=cfg.nextVersion, tag='v'+to, name='FloatingLyrics-'+to+'-win64-Setup.exe';
const source=ORIGIN+'/releases/download/'+tag+'/'+name, cdn='https://release-assets.githubusercontent.com/github-production-release-asset/1/00000000-0000-0000-0000-000000000001';
const stats={metadata:0,asset:0,notice:0,dialog:0,shell:0,quit:0};
const raw={draft:false,prerelease:false,tag_name:tag,html_url:ORIGIN+'/releases/tag/'+tag,
 assets:[{name,state:'uploaded',size:cfg.size,digest:'sha256:'+cfg.sha256,browser_download_url:source}]};
const net={request(opt) {
 assert.equal(opt.method,'GET');assert.equal(opt.credentials,'omit');assert.equal(opt.redirect,'manual');assert.equal(opt.useSessionCookies,false);
 assert.ok([ENDPOINT,source,cdn].includes(opt.url),'fixture never performs external networking');
 const req=new EventEmitter();req.setHeader=()=>{};let response=null;
 req.abort=()=>{response?.destroy();req.emit('abort');};
 req.end=()=>setImmediate(()=>{
   if(opt.url===source){req.emit('redirect',302,'GET',cdn);return;}
   if(opt.url===ENDPOINT){stats.metadata++;response=Readable.from([Buffer.from(JSON.stringify(raw))]);response.headers={'content-type':['application/json']};}
   else{stats.asset++;response=fs.createReadStream(cfg.asset);response.headers={'content-type':['application/octet-stream'],'content-length':[String(cfg.size)]};}
   response.statusCode=200;req.emit('response',response);
 });
 return req;
}};
let api;const choice=[1,0], shellResult=p.join(stateDir,'shell-accepted.json'), blocked=p.join(stateDir,'shell-denied.json');
const electron={
 app:{getVersion:()=>from,getPath:k=>{assert.equal(k,'exe');return process.execPath;},isPackaged:true},
 net,session:{fromPartition:()=>({fixture:true})},clipboard:{writeText:()=>{throw Error('release link not needed');}},
 dialog:{async showMessageBox(options){assert.equal(options.cancelId,1);assert.equal(options.defaultId,1);assert.equal(options.buttons[0],'安装并重启');assert.ok(options.message.includes(to));stats.dialog++;const response=choice.shift();assert.notEqual(response,undefined);trace('app-confirmation',{response});return {response};}},
 shell:{async openPath(target){
   stats.shell++;assert.equal(stats.dialog,2,'no handoff before affirmative choice');
   assert.equal(p.resolve(target).toLowerCase(),p.resolve(process.env.LOCALAPPDATA,'FloatingLyrics-UpdateCache','v'+to+'-'+cfg.sha256,name).toLowerCase());
   const zone=await f.readFile(target+':Zone.Identifier','utf8');assert.match(zone,/^ZoneId=3\r?$/m);assert.ok(zone.includes('HostUrl='+source));
   trace('windows-zone-verified',{zone:3,sha256:cfg.sha256});
   const readyPath=p.join(stateDir,'setup-target.txt'), tmp=readyPath+'.writing';
   await f.writeFile(tmp,target,{flag:'wx',encoding:'utf8'});
   await f.rename(tmp,readyPath);
   trace('target-written');
   // CI only: the already-running standard-user PowerShell observes the atomically
   // published path and invokes Windows Shell normally. It never fabricates a receipt.
   return wait(()=>{
     if(fs.existsSync(blocked)){throw Error('Windows Shell declined or failed: '+fs.readFileSync(blocked,'utf8'));}
     if(fs.existsSync(shellResult))return 'accepted';
     return false;
   },45000,'The nested broker did not acknowledge normal Windows Shell; no OS confirmation was dismissed.').then(()=>'');
 }}
};
(async()=>{
 assert.equal(process.platform,'win32');assert.equal(from,cfg.fromVersion);assert.ok(redirects(cdn));
 trace('installed-engine-loaded',{version:from,ownsEngine:process.execPath.toLowerCase()===cfg.engine.toLowerCase()});
 assert.equal(process.execPath.toLowerCase(),cfg.engine.toLowerCase());
 api=attachUpdater({electron,refresh:()=>{},notify:()=>stats.notice++,quit:()=>{stats.quit++;},prefs:{enabled:true,lastChecked:0},save:()=>{}});
 const items=()=>api.item().submenu;
 assert.ok(items().some(x=>x.label.includes('安装版')&&x.label.includes(from)),'installed .15 must recognize real receipts');
 assert.ok(items().some(x=>x.type==='checkbox'&&x.checked),'automatic downloads enabled');
 const ready=()=>items().find(x=>x.label.includes(to)&&x.label.includes('并重启')&&x.click);
 const btn=await wait(ready,105000,'the real production startup timer did not make the update ready');
 assert.equal(stats.asset,1);assert.equal(stats.shell,0);assert.equal(stats.quit,0);
 trace('menu-ready-no-execution',{version:to,downloadCount:stats.asset});
 btn.click();await wait(()=>stats.dialog===1,4000,'first confirmation not shown');await sleep(100);
 assert.equal(stats.shell,0);assert.equal(stats.quit,0);assert.equal(stats.metadata,1);assert.ok(ready());trace('later-keeps-running');
 ready().click();
 let pending=false;
 await wait(()=>{
   const labels=items().map(x=>x.label).filter(Boolean);
   if(!pending&&labels.some(label=>label.includes('Windows 暂未确认'))){
     pending=true;
     assert.equal(stats.quit,0);
     assert.ok(labels.includes('在文件夹中显示已校验安装包'));
     trace('timed-out-keeping-app-open',{hasSafeReveal:true});
   }
   if(fs.existsSync(blocked))throw Error('OS handoff did not complete; no OS prompt was dismissed.');
   return stats.quit===1;
 },54000,'a timely native confirmation did not arrive; the app did not quit and no Windows prompt was dismissed');
 assert.equal(stats.asset,1);assert.equal(stats.metadata,2);assert.equal(stats.shell,1);assert.equal(stats.dialog,2);
 api.dispose();trace('old-host-exiting',{...stats});process.exit(0);
})().catch(e=>{
 try {
   const menu=api?.item().submenu.map(x=>x.label).filter(Boolean).slice(0,8);
   api?.dispose();trace('failed',{message:e.message,menu,stats});
 }catch{}
 console.error(e);process.exit(1);
});
'@ | Set-Content -LiteralPath $jsFile -Encoding utf8NoBOM
@'
[CmdletBinding()]param([Parameter(Mandatory)][string]$Config,[Parameter(Mandatory)][string]$StateDir)
$ErrorActionPreference='Stop'
$utf8=[Text.UTF8Encoding]::new($false)
function Out-Result($name,$obj){$p=Join-Path $StateDir $name;$tmp=$p+'.tmp';[IO.File]::WriteAllText($tmp,($obj|ConvertTo-Json -Compress),$utf8);[IO.File]::Move($tmp,$p)}
function Phase($name,$argsForLog=@{}){
  $row=@{time=[datetime]::UtcNow.ToString('o');phase=$name}
  foreach($k in $argsForLog.Keys){$row[$k]=$argsForLog[$k]}
  [IO.File]::AppendAllText((Join-Path $StateDir 'broker-phases.jsonl'),(($row|ConvertTo-Json -Compress)+[Environment]::NewLine),$utf8)
}
$installer=$null
try {
  Phase 'entered' @{session=(Get-Process -Id $PID).SessionId;userInteractive=[Environment]::UserInteractive}
  $c=Get-Content -LiteralPath $Config -Raw | ConvertFrom-Json
  if([IO.Path]::GetFullPath($StateDir) -ine [IO.Path]::GetFullPath($c.stateDir)){throw 'State directory mismatch.'}
  $target=[IO.File]::ReadAllText((Join-Path $StateDir 'setup-target.txt'))
  $expected=Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) ("FloatingLyrics-UpdateCache\v" + $c.nextVersion + "-" + $c.sha256 + "\FloatingLyrics-" + $c.nextVersion + "-win64-Setup.exe")
  if ([IO.Path]::GetFullPath($target) -ine [IO.Path]::GetFullPath($expected)) { throw 'Unexpected handoff path.' }
  if ((Get-FileHash -LiteralPath $target).Hash -ine $c.sha256) { throw 'Fresh digest does not match the build manifest.' }
  $zone=Get-Content -LiteralPath $target -Stream Zone.Identifier -Raw
  if ($zone -notmatch '(?m)^ZoneId=3\r?$') { throw 'MOTW is missing; not launching.' }
  $start=[Diagnostics.ProcessStartInfo]::new()
  Phase 'sha256-and-zone-verified' @{zone=3}
  $start.FileName=$target; $start.UseShellExecute=$true; $start.Verb='open'; $start.ErrorDialog=$true; $start.WorkingDirectory=$StateDir
  # /S is only the NSIS fixture's GUI switch; normal Windows shell, attachment handling,
  # and all OS security/signer prompts remain in force. No elevation or forced UI clicks.
  $start.Arguments='/S'
  Phase 'before-Windows-Shell'
  $installer=[QAFloatingShellOpen]::Open($start,45000)
  if ($null -eq $installer) { throw 'Shell has not returned an installer handle.' }
  Phase 'after-Windows-Shell' @{pid=$installer.Id}
  Out-Result 'shell-accepted.json' @{method='Windows Shell/open';pid=$installer.Id}
  if (-not $installer.WaitForExit(200000)) { throw 'Setup did not finish; any Windows prompt must be answered by a person on an interactive desktop.' }
  Out-Result 'setup-exit.json' @{code=$installer.ExitCode}
} catch {
  $inner=$_.Exception.InnerException
  $cause=if($inner){$inner}else{$_.Exception}
  $code=if($cause -is [ComponentModel.Win32Exception]){$cause.NativeErrorCode}else{$null}
  $ackTimedOut=$null -eq $installer -and $cause -is [TimeoutException]
  Phase 'handoff-not-completed' @{ackTimedOut=$ackTimedOut;win32=$code}
  Out-Result 'shell-denied.json' @{message=$cause.Message;hresult=$cause.HResult;win32=$code;ackTimedOut=$ackTimedOut}
} finally {
  if($null -ne $installer){$installer.Dispose()}
}
'@ | Set-Content -LiteralPath $broker -Encoding utf8NoBOM
@{fromVersion=$FromVersion; nextVersion=$NextVersion; stateDir=$state; asset=$asset; sha256=$hash; engine=$engine; size=(Get-Item -LiteralPath $asset).Length; broker=$broker} | ConvertTo-Json -Compress | Set-Content -LiteralPath $config -Encoding utf8NoBOM
$window=Join-Path $profile 'window-state.json'; $prefs=Get-Content -LiteralPath $window -Raw | ConvertFrom-Json
Need ($prefs.lyricLayout -eq 'edge' -and $prefs.coverPans.'demo:cover'.x -eq 31.25) 'Expected synthetic sentinels missing.'
$lrc=@(Get-ChildItem (Join-Path $profile 'local-lyrics') -Filter *.lrc -File);$alignment=@(Get-ChildItem (Join-Path $profile 'lyric-alignment') -Filter *.offset -File);Need ($lrc.Count -gt 0 -and $alignment.Count -gt 0) 'Required synthetic lyrics/offset fixtures absent.'
$oldHashes=@{};foreach($p in @($window)+@($lrc.FullName)+@($alignment.FullName)){$oldHashes[$p]=Sha $p}
$saved=[Environment]::GetEnvironmentVariable('ELECTRON_RUN_AS_NODE','Process')
try {
 $env:ELECTRON_RUN_AS_NODE='1'
 $hostOut=Join-Path $state 'menu-host.stdout'
 $hostErr=Join-Path $state 'menu-host.stderr'
 $hostProc=Start-Process -FilePath $engine -ArgumentList ('"'+$jsFile+'" "'+$config+'"') -WorkingDirectory $state -PassThru -WindowStyle Hidden -RedirectStandardOutput $hostOut -RedirectStandardError $hostErr
} finally {[Environment]::SetEnvironmentVariable('ELECTRON_RUN_AS_NODE',$saved,'Process')}
try {
 # The marked install path cannot be consumed before the actual window update menu action
 # passes its verified package. The worker retaining its standard-user Windows
 # desktop context starts the broker itself, with no automated security approval.
 $request=Join-Path $state 'setup-target.txt'
 Until { (Test-Path -LiteralPath $request -PathType Leaf) -or $hostProc.HasExited } 125000 'The installed host never published a normal Windows Shell request.'
 if (Test-Path -LiteralPath $request -PathType Leaf) { & $broker -Config $config -StateDir $state }
 Need ($hostProc.WaitForExit(60000)) 'Installed menu harness did not exit; no system consent was bypassed.'
 Need ($hostProc.ExitCode -eq 0) ("Installed menu harness failed with exit "+$hostProc.ExitCode+"; see its phase and native Shell evidence.")
} finally {
 foreach($known in 'trace.jsonl','menu-host.stderr','menu-host.stdout','broker-phases.jsonl','shell-denied.json','shell-accepted.json'){
     $transcript=Join-Path $state $known
     if(Test-Path -LiteralPath $transcript -PathType Leaf){Get-Content -LiteralPath $transcript -Tail 30}
 }
}
# The broker has returned; no background process will write a missing receipt.
$denied=Join-Path $state 'shell-denied.json'
$setupExit=Join-Path $state 'setup-exit.json'
if(Test-Path -LiteralPath $denied){throw ('Windows Shell did not complete normally: '+[IO.File]::ReadAllText($denied))}
Need (Test-Path -LiteralPath $setupExit -PathType Leaf) 'The broker finished without an installer-exit receipt.'
Need ((Get-Content -LiteralPath $setupExit -Raw|ConvertFrom-Json).code -eq 0) 'Synthetic-next Setup returned nonzero.'
$reg=Get-ItemProperty -LiteralPath $arp; $build=Get-Content (Join-Path $root 'build-info.json') -Raw|ConvertFrom-Json
Need ($reg.DisplayVersion -ceq $NextVersion -and $reg.InstallLocation -eq $root -and $build.version -ceq $NextVersion -and (Get-Content $pack -Raw|ConvertFrom-Json).version -ceq $NextVersion) 'Setup returned but installed version or registration did not really advance.'
if($manifest.PSObject.Properties['appCommit']){Need ($build.commit -ceq $manifest.appCommit) 'The installed source does not match the synthetic build.'}
foreach($entry in $manifest.files.PSObject.Properties){$f=Join-Path $root ($entry.Name.Replace('/','\')); Need ((Sha $f) -ieq $entry.Value) ('Installed next payload mismatch: '+$entry.Name)}
foreach($p in $oldHashes.Keys){Need ((Sha $p) -ceq $oldHashes[$p]) 'Confirmed update altered user settings, cropped covers, LRC or offsets.'}
'PASS: auto-fetch, actual window update menu: Later then Install & Restart, official-asset checks, NTFS ZoneId=3, Windows Shell/open, prior host exit; new Setup installed with prior data intact.'
$programs=[Environment]::GetFolderPath([Environment+SpecialFolder]::Programs)
$shortcut=Join-Path $programs '浮词（安装版）\浮词演示.lnk'
Need (Test-Path -LiteralPath $shortcut -PathType Leaf) 'Installed demo Start-menu shortcut is missing.'
# Verify the shortcut target; use the real shortcut itself, not a hand-spawned synthetic renderer.
$link=(New-Object -ComObject WScript.Shell).CreateShortcut($shortcut)
Need ($link.TargetPath -eq $launcher -and $link.Arguments -eq '--demo') 'Start-menu link does not point at the upgraded application.'
$log=Join-Path $profile 'logs\main.log'; if(Test-Path -LiteralPath $log){[IO.File]::Move($log,(Join-Path $state 'before-restart.log'))}
try {
 Start-Process -FilePath $shortcut -WorkingDirectory $state
 Until {(Test-Path -LiteralPath $log) -and ((@(ProbeProcesses $engine)).Count -gt 0) -and ((Get-Content -LiteralPath $log -Raw) -match 'renderer ready')} 75000 'The new version never displayed its real renderer after opening the Start-menu shortcut.'
 $after=Get-Content -LiteralPath $window -Raw|ConvertFrom-Json; Need ($after.lyricLayout -eq $prefs.lyricLayout -and $after.coverPans.'demo:cover'.x -eq $prefs.coverPans.'demo:cover'.x) 'Restart lost existing user preferences.'
 foreach($p in (@($lrc.FullName)+@($alignment.FullName))){Need ((Sha $p) -ceq $oldHashes[$p]) 'Restart altered per-song files.'}
 'PASS: a separate open of the newly installed real Start-menu shortcut loads its Electron renderer and the existing profile. This is not proof of automatic relaunch.'
} finally {
 foreach($proc in @(ProbeProcesses $engine)){$fresh=Get-CimInstance Win32_Process -Filter ('ProcessId = '+$proc.ProcessId);if($fresh -and $fresh.ExecutablePath -eq $engine){Stop-Process -Id $proc.ProcessId -ErrorAction SilentlyContinue}}
}
