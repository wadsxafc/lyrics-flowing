[CmdletBinding()]param([Parameter(Mandatory)][string]$Dist,[string]$FromVersion='1.0.15',[string]$NextVersion='1.0.16')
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
$state=Join-Path ([IO.Path]::GetTempPath()) ('floating-menu-e2e-'+[guid]::NewGuid().ToString('n'))
[void][IO.Directory]::CreateDirectory($state)
$jsFile=Join-Path $state 'drive.cjs';$broker=Join-Path $state 'normal-shell-open.ps1';$config=Join-Path $state 'config.json'
@'
'use strict';
// Executed by the *installed* v1.0.15 Electron engine, in Node mode, in disposable Windows CI.
// Test adapters: GitHub is replayed from the pinned local CI package; modal user choice is simulated.
const fs=require('node:fs'), f=require('node:fs/promises'), p=require('node:path'), assert=require('node:assert/strict');
const {EventEmitter}=require('node:events'), {Readable}=require('node:stream'), {spawn}=require('node:child_process');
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
   await f.writeFile(p.join(stateDir,'setup-target.txt'),target,{flag:'wx',encoding:'utf8'});
   const child=spawn(cfg.pwsh,['-NoLogo','-NoProfile','-File',cfg.broker,'-Config',process.argv[2]],{shell:false,windowsHide:false,detached:true,stdio:'ignore',cwd:stateDir});
   child.on('error',e=>trace('broker-error',{message:e.message}));child.unref();
   return wait(()=>{if(fs.existsSync(blocked)){throw Error('Windows Shell declined the fixture: '+fs.readFileSync(blocked,'utf8'));}return fs.existsSync(shellResult)?'accepted':false;},45000,'Windows did not acknowledge launch; OS consent may require an interactive desktop (not bypassed).').then(()=>'');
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
 await wait(()=>{const err=items().find(x=>x.enabled===false&&x.label&&/未打开|不可|失败|校验/.test(x.label)&&!x.label.includes('已下载'));if(err&&fs.existsSync(blocked))throw Error('OS did not allow launch.');return stats.quit===1;},54000,'accepted handoff did not exit the installed host; no Windows prompt was dismissed');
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
[CmdletBinding()]param([Parameter(Mandatory)][string]$Config)
$ErrorActionPreference='Stop'
$c=Get-Content -LiteralPath $Config -Raw | ConvertFrom-Json
$utf8=[Text.UTF8Encoding]::new($false)
function Out-Result($name,$obj){$p=Join-Path $c.stateDir $name;$tmp=$p+'.tmp';[IO.File]::WriteAllText($tmp,($obj|ConvertTo-Json -Compress),$utf8);[IO.File]::Move($tmp,$p)}
try {
  $target=[IO.File]::ReadAllText((Join-Path $c.stateDir 'setup-target.txt'))
  $expected=Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) ("FloatingLyrics-UpdateCache\v" + $c.nextVersion + "-" + $c.sha256 + "\FloatingLyrics-" + $c.nextVersion + "-win64-Setup.exe")
  if ([IO.Path]::GetFullPath($target) -ine [IO.Path]::GetFullPath($expected)) { throw 'Unexpected handoff path.' }
  if ((Get-FileHash -LiteralPath $target).Hash -ine $c.sha256) { throw 'Fresh digest does not match the build manifest.' }
  $zone=Get-Content -LiteralPath $target -Stream Zone.Identifier -Raw
  if ($zone -notmatch '(?m)^ZoneId=3\r?$') { throw 'MOTW is missing; not launching.' }
  $start=[Diagnostics.ProcessStartInfo]::new()
  $start.FileName=$target; $start.UseShellExecute=$true; $start.Verb='open'; $start.WorkingDirectory=$c.stateDir
  # /S is only the NSIS fixture's GUI switch; normal Windows shell, attachment handling,
  # and all OS security/signer prompts remain in force. No elevation or forced UI clicks.
  $start.Arguments='/S'
  $installer=[Diagnostics.Process]::Start($start)
  if ($null -eq $installer) { throw 'Shell has not returned an installer handle.' }
  Out-Result 'shell-accepted.json' @{method='Windows Shell/open';pid=$installer.Id}
  if (-not $installer.WaitForExit(200000)) { throw 'Setup did not finish; any Windows prompt must be answered by a person on an interactive desktop.' }
  Out-Result 'setup-exit.json' @{code=$installer.ExitCode}
} catch { Out-Result 'shell-denied.json' @{message=$_.Exception.Message}; exit 1 }
'@ | Set-Content -LiteralPath $broker -Encoding utf8NoBOM
@{fromVersion=$FromVersion; nextVersion=$NextVersion; stateDir=$state; asset=$asset; sha256=$hash; engine=$engine; size=(Get-Item -LiteralPath $asset).Length; broker=$broker; pwsh=(Get-Process -Id $PID).Path} | ConvertTo-Json -Compress | Set-Content -LiteralPath $config -Encoding utf8NoBOM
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
 $exited=$hostProc.WaitForExit(175000)
 foreach($known in 'trace.jsonl','menu-host.stderr','menu-host.stdout','shell-denied.json'){
     $transcript=Join-Path $state $known
     if(Test-Path -LiteralPath $transcript -PathType Leaf){Get-Content -LiteralPath $transcript -Tail 30}
 }
 Need $exited 'Installed menu harness did not exit; no system consent was bypassed.'
 Need ($hostProc.ExitCode -eq 0) ("Installed menu harness failed with exit "+$hostProc.ExitCode+"; see the preceding phase and native outcome.")
} finally {[Environment]::SetEnvironmentVariable('ELECTRON_RUN_AS_NODE',$saved,'Process')}
Until { (Test-Path (Join-Path $state 'setup-exit.json')) -or (Test-Path (Join-Path $state 'shell-denied.json')) } 205000 'No installer completion; OS UI was not bypassed.'
if(Test-Path (Join-Path $state 'shell-denied.json')){throw ('Windows Shell refused or required user action: '+[IO.File]::ReadAllText((Join-Path $state 'shell-denied.json')))}
Need ((Get-Content (Join-Path $state 'setup-exit.json') -Raw|ConvertFrom-Json).code -eq 0) 'Synthetic-next Setup returned nonzero.'
$reg=Get-ItemProperty -LiteralPath $arp; $build=Get-Content (Join-Path $root 'build-info.json') -Raw|ConvertFrom-Json
Need ($reg.DisplayVersion -ceq $NextVersion -and $reg.InstallLocation -eq $root -and $build.version -ceq $NextVersion -and (Get-Content $pack -Raw|ConvertFrom-Json).version -ceq $NextVersion) 'Setup returned but installed version or registration did not really advance.'
if($manifest.PSObject.Properties['appCommit']){Need ($build.commit -ceq $manifest.appCommit) 'The installed source does not match the synthetic build.'}
foreach($entry in $manifest.files.PSObject.Properties){$f=Join-Path $root ($entry.Name.Replace('/','\')); Need ((Sha $f) -ieq $entry.Value) ('Installed next payload mismatch: '+$entry.Name)}
foreach($p in $oldHashes.Keys){Need ((Sha $p) -ceq $oldHashes[$p]) 'Confirmed update altered user settings, cropped covers, LRC or offsets.'}
'PASS: auto-fetch, actual tray menu: Later then Install & Restart, official-asset checks, NTFS ZoneId=3, Windows Shell/open, prior host exit; new Setup installed with prior data intact.'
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
