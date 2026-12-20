[CmdletBinding()]param(
 [Parameter(Mandatory)][string]$Dist,[string]$FromVersion='1.0.15',[string]$NextVersion='1.0.16',[string]$EvidenceDirectory
)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
function Need([bool]$ok,[string]$why){if(-not $ok){throw $why}}
function Until([scriptblock]$check,[int]$ms,[string]$why){
 $end=[datetime]::UtcNow.AddMilliseconds($ms);do{if(& $check){return};Start-Sleep -Milliseconds 180}while([datetime]::UtcNow -lt $end);throw $why
}
function Sha($p){(Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant()}
function Json($p){Get-Content -LiteralPath $p -Raw|ConvertFrom-Json}
function Probe-Engine([string]$engine){Get-CimInstance Win32_Process -Filter "Name = 'FloatingLyrics.exe'"|Where-Object {$_.ExecutablePath -eq $engine}}
$who=[Security.Principal.WindowsIdentity]::GetCurrent();$me=$who.Name.Split('\')[-1]
Need ($me -match '^ficiqa[0-9a-f]{8}$' -and -not ([Security.Principal.WindowsPrincipal]::new($who)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) 'Only an already-provisioned standard QA account is supported.'
Need ($FromVersion -match '^\d+\.\d+\.\d+$' -and $NextVersion -match '^\d+\.\d+\.\d+$' -and [version]$NextVersion -gt [version]$FromVersion) 'Invalid fixture versions.'
$local=[Environment]::GetFolderPath('LocalApplicationData');$homeDir=[Environment]::GetFolderPath('UserProfile')
Need ((Split-Path $homeDir -Leaf) -match '^ficiqa[0-9a-f]{8}(?:[.-].*)?$' -and $local.StartsWith(($homeDir.TrimEnd('\')+'\'),[StringComparison]::OrdinalIgnoreCase)) 'Not a disposable Known Folder.'
$root=Join-Path $local 'Programs\FloatingLyrics';$profile=Join-Path $local 'FloatingLyrics-Branch-20261219'
$engine=Join-Path $root 'engine\FloatingLyrics.exe';$pack=Join-Path $root 'engine\resources\app\package.json'
$arp='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\FiciFloatingLyrics'
$reg=Get-ItemProperty -LiteralPath $arp
Need ($reg.DisplayVersion -ceq $FromVersion -and $reg.InstallLocation -eq $root -and (Json $pack).version -ceq $FromVersion) 'The candidate per-user application is not installed.'
Need (@(Probe-Engine $engine).Count -eq 0) 'Prior fixture engine is still running.'
# Exercise the actual installed ownership receipt, not only CI's output manifest.
$launcher=Join-Path $root 'FloatingLyrics.exe'
$ownership=Json (Join-Path $root '.fici-program-files.json')
$launcherEntry=$ownership.files.PSObject.Properties['FloatingLyrics.exe']
Need ($null -ne $launcherEntry) 'Setup omitted the root launcher from its installed ownership manifest.'
Need ($launcherEntry.Value -ceq (Sha $launcher)) 'Setup recorded the wrong root launcher digest.'
$asset=Join-Path $Dist ("FloatingLyrics-"+$NextVersion+"-win64-Setup.exe")
$manifest=Json (Join-Path $Dist 'next-engine-manifest.json')
$sha=Sha $asset
Need ($manifest.setupSHA256 -ceq $sha) 'Synthetic next package must match its separate CI manifest.'
$state=if($EvidenceDirectory){$EvidenceDirectory}else{Join-Path ([IO.Path]::GetTempPath()) ('floating-menu-e2e-'+[guid]::NewGuid().ToString('n'))}
Need (-not (Test-Path -LiteralPath $state)) 'Forward bridge requires a fresh evidence directory.'
[void][IO.Directory]::CreateDirectory($state)
$js=Join-Path $state 'drive.cjs';$cfgPath=Join-Path $state 'config.json'
@'
'use strict';
// Run the installed backend. Replay GitHub and the app-level buttons only.
// Native Windows Shell, security checks, Setup and restart are the real path.
const fs=require('node:fs'),p=require('node:path'),assert=require('node:assert/strict');
const {EventEmitter}=require('node:events'),{Readable}=require('node:stream');
const cfg=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
const root=p.join(p.dirname(process.execPath),'resources','app');
const from=require(p.join(root,'package.json')).version,to=cfg.to,tag='v'+to;
const {attachUpdater}=require(p.join(root,'backend','update-menu'));
const {ENDPOINT,ORIGIN,redirects}=require(p.join(root,'backend','verified-update'));
const name='FloatingLyrics-'+to+'-win64-Setup.exe',source=ORIGIN+'/releases/download/'+tag+'/'+name;
const cdn='https://release-assets.githubusercontent.com/github-production-release-asset/1/00000000-0000-0000-0000-000000000001';
const stats={metadata:0,asset:0,dialog:0,quit:0},choices=[1,0];
function trace(stage,values={}){fs.appendFileSync(p.join(cfg.state,'trace.jsonl'),JSON.stringify({time:new Date().toISOString(),stage,...values})+'\n');}
async function wait(check,ms,why){const stop=Date.now()+ms;do{if(check())return;await new Promise(resolve=>setTimeout(resolve,120));}while(Date.now()<stop);throw Error(why);}
const metadata={draft:false,prerelease:false,tag_name:tag,html_url:ORIGIN+'/releases/tag/'+tag,
 assets:[{name,state:'uploaded',size:cfg.size,digest:'sha256:'+cfg.sha,browser_download_url:source}]};
const net={request(opt){
 assert.equal(opt.method,'GET');assert.equal(opt.credentials,'omit');assert.equal(opt.redirect,'manual');assert.equal(opt.useSessionCookies,false);
 assert.ok([ENDPOINT,source,cdn].includes(opt.url),'the fixture never reaches an external destination');
 const r=new EventEmitter();r.setHeader=()=>{};let response;
 r.abort=()=>{response?.destroy();r.emit('abort');};
 r.end=()=>setImmediate(()=>{
   if(opt.url===source){r.emit('redirect',302,'GET',cdn);return;}
   if(opt.url===ENDPOINT){stats.metadata++;response=Readable.from([Buffer.from(JSON.stringify(metadata))]);response.headers={'content-type':['application/json']};}
   else{stats.asset++;response=fs.createReadStream(cfg.asset);response.headers={'content-type':['application/octet-stream'],'content-length':[String(cfg.size)]};}
   response.statusCode=200;r.emit('response',response);
 });
 return r;
}};
const target=p.join(process.env.LOCALAPPDATA,'FloatingLyrics-UpdateCache','v'+to+'-'+cfg.sha,name);
const noLegacyShell=()=>{trace('wrong-shell-adapter');throw Error('Expected the installed supervisor, not the historical shell adapter.');};
let api,terminal='';
const terminalDiagnostics=new Set(['update-revalidation-rejected','update-native-preflight-rejected','update-spawn-rejected','update-runner-closed-without-grant','update-driver-terminal']);
function nativeLog(event,code){
  trace(event,{code});
  if(terminalDiagnostics.has(event)&&!terminal)terminal=event+':'+code;
}
(async()=>{
 assert.equal(process.platform,'win32');assert.equal(from,cfg.from);
 assert.equal(process.execPath.toLowerCase(),cfg.engine.toLowerCase());assert.ok(redirects(cdn));
 trace('exact-installed-update-backend',{version:from});
 api=attachUpdater({
   electron:{
     app:{getVersion:()=>from,getPath:k=>{assert.equal(k,'exe');return process.execPath;},isPackaged:true},
     net,session:{fromPartition:()=>({})},shell:{openPath:noLegacyShell,showItemInFolder:noLegacyShell},clipboard:{writeText:noLegacyShell},
     dialog:{async showMessageBox(options){
       assert.deepEqual(options.buttons,['立即更新','稍后']);assert.equal(options.cancelId,1);assert.equal(options.defaultId,1);
       assert.ok(options.message.includes(to));assert.ok(fs.existsSync(target));
       assert.match(fs.readFileSync(target+':Zone.Identifier','utf8'),/^ZoneId=3\r?$/m);
       stats.dialog++;const response=choices.shift();assert.notEqual(response,undefined);
       trace('app-confirmation',{response,version:to});return {response};
     }}
   },
   formalInApp:true,visible:()=>true,refresh:()=>{},notify:()=>{},prefs:{enabled:true,lastChecked:0},save:()=>{},
   saveDismissed:v=>trace('user-deferred-version',{version:v}),log:nativeLog,
   quit:()=>{assert.equal(stats.dialog,2);assert.equal(stats.metadata,2);assert.equal(stats.asset,1);stats.quit++;trace('old-process-released-after-native-stage',stats);api.dispose();process.exit(0);},
 });
 assert.equal(api.item().label,'检查更新');assert.equal('submenu' in api.item(),false);
 await wait(()=>stats.dialog===1,90000,'Startup did not present a verified ready update.');
 await new Promise(resolve=>setTimeout(resolve,300));
 assert.equal(stats.quit,0);assert.equal(stats.asset,1);assert.equal(stats.metadata,1);
 assert.ok(!fs.readdirSync(p.dirname(target)).some(e=>e.startsWith('handoff-')),'Later must not start a supervisor');
 trace('later-kept-app-open');
 api.item().click();
 await wait(()=>terminal,155000,'The installed Windows supervisor did not release the old process. No OS permission was bypassed.');
 // Fail early for a classified preflight/spawn/exit, but keep a pending
 // true Windows consent request bounded without fabricating any outcome.
 await new Promise(resolve=>setTimeout(resolve,250));
 throw Error('Native handoff was rejected before cutover: '+terminal);
})().catch(err=>{trace('failed',{message:err.message,stats});api?.dispose();console.error(err.message);process.exit(1);});
'@ | Set-Content -LiteralPath $js -Encoding utf8NoBOM
@{from=$FromVersion;to=$NextVersion;state=$state;sha=$sha;asset=$asset;engine=$engine;size=(Get-Item -LiteralPath $asset).Length} | ConvertTo-Json -Compress | Set-Content -LiteralPath $cfgPath -Encoding utf8NoBOM
$statePath=Join-Path $profile 'window-state.json';$prefs=Json $statePath
$lrc=@(Get-ChildItem (Join-Path $profile 'local-lyrics') -Filter *.lrc -File)
$offsets=@(Get-ChildItem (Join-Path $profile 'lyric-alignment') -Filter *.offset -File)
Need ($lrc.Count -gt 0 -and $offsets.Count -gt 0) 'Test profile data is missing.'
$old=@{};foreach($item in @($lrc)+@($offsets)){$old[$item.FullName]=Sha $item.FullName}
$oldLog=Join-Path $profile 'logs\main.log'
if(Test-Path -LiteralPath $oldLog){[IO.File]::Move($oldLog,(Join-Path $state 'before-restart.log'))}
$asNode=[Environment]::GetEnvironmentVariable('ELECTRON_RUN_AS_NODE','Process')
try{
 $env:ELECTRON_RUN_AS_NODE='1'
 $hostProc=Start-Process -FilePath $engine -ArgumentList ('"'+$js+'" "'+$cfgPath+'"') -WorkingDirectory $state -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $state 'menu-host.stdout') -RedirectStandardError (Join-Path $state 'menu-host.stderr')
}finally{[Environment]::SetEnvironmentVariable('ELECTRON_RUN_AS_NODE',$asNode,'Process')}
$updateDir=Join-Path $local ('FloatingLyrics-UpdateCache\v'+$NextVersion+'-'+$sha)
function Transactions {
 if(Test-Path -LiteralPath $updateDir -PathType Container){Get-ChildItem -LiteralPath $updateDir -Directory -Filter handoff-*|Where-Object {$_.Name -match '^handoff-[0-9a-f]{32}$'}}
}
try {
 Need ($hostProc.WaitForExit(235000)) 'Installed update host timed out. Do not bypass or dismiss Windows UI in the hosted test.'
 Need ($hostProc.ExitCode -eq 0) 'Installed update host did not report a valid old-process exit.'
 $transactions=@(Transactions)
 Need ($transactions.Count -eq 1) 'Expected exactly one genuine supervisor transaction after Later.'
 $tx=$transactions[0].FullName;$runnerResult=Join-Path $tx 'runner-result.json'
 Until {Test-Path -LiteralPath $runnerResult -PathType Leaf} 85000 'No terminal result from the real Windows supervisor.'
 $result=Json $runnerResult
 Need ($result.stage -ceq 'installed' -and $result.code -eq 0 -and $result.version -ceq $NextVersion -and $result.commit -ceq $manifest.appCommit) 'The real released Setup exited or did not install the expected source.'
 $nativeTrace=@(Get-Content -LiteralPath (Join-Path $tx 'runner-trace.jsonl')|ForEach-Object {$_|ConvertFrom-Json})
 Need (@($nativeTrace|Where-Object {$_.stage -ceq 'before-windows-shell' -and $_.zone -eq 3}).Count -eq 1 -and @($nativeTrace|Where-Object {$_.stage -ceq 'windows-opened'}).Count -eq 1 -and @($nativeTrace|Where-Object {$_.stage -ceq 'ready' -and $_.commit -ceq $manifest.appCommit}).Count -eq 1) 'Native approval, Internet mark or staged identity was not shown.'
 $installed=Json (Join-Path $root 'build-info.json');$reg=Get-ItemProperty -LiteralPath $arp
 Need ($reg.DisplayVersion -ceq $NextVersion -and $reg.InstallLocation -eq $root -and $installed.version -ceq $NextVersion -and $installed.commit -ceq $manifest.appCommit -and (Json $pack).version -ceq $NextVersion) 'Native Windows install did not really advance.'
 foreach($entry in $manifest.files.PSObject.Properties){$f=Join-Path $root ($entry.Name.Replace('/','\'));Need ((Sha $f) -ceq $entry.Value) ('Installed next payload mismatch: '+$entry.Name)}
 Until {(Test-Path -LiteralPath $oldLog) -and @(Probe-Engine $engine).Count -gt 0 -and (Get-Content -LiteralPath $oldLog -Raw) -match 'renderer ready'} 75000 'The verified installed version did not automatically restart its real Electron renderer.'
 $programs=[Environment]::GetFolderPath([Environment+SpecialFolder]::Programs)
 $shortcut=Join-Path $programs '浮词（安装版）\浮词演示.lnk'
 Need (Test-Path -LiteralPath $shortcut -PathType Leaf) 'Installed demo Start-menu shortcut is missing.'
 $link=(New-Object -ComObject WScript.Shell).CreateShortcut($shortcut)
 Need ($link.TargetPath -eq (Join-Path $root 'FloatingLyrics.exe') -and $link.Arguments -eq '--demo') 'Start-menu link no longer points at the upgraded application.'
 $after=Json $statePath
 Need ($after.lyricLayout -ceq $prefs.lyricLayout -and $after.backdrop -ceq $prefs.backdrop -and $after.coverPans.'demo:cover'.x -eq $prefs.coverPans.'demo:cover'.x) 'Update changed original window settings.'
 foreach($f in $old.Keys){Need ((Sha $f) -ceq $old[$f]) 'Update changed existing LRC or timing data.'}
 'PASS: Startup verified download, Later preserves the app, one app approval invokes the genuine Windows supervisor, and exact Setup advances and restarts with prior data intact.'
}finally{
 foreach($known in 'trace.jsonl','menu-host.stderr'){
   $p=Join-Path $state $known;if(Test-Path -LiteralPath $p -PathType Leaf){Get-Content -LiteralPath $p -Tail 25}
 }
 $runs=@(Transactions)
 ('Native supervisor transaction count: '+$runs.Count)
 foreach($run in $runs){
   foreach($leaf in 'runner-trace.jsonl','runner-result.json'){
     $p=Join-Path $run.FullName $leaf;if(Test-Path -LiteralPath $p -PathType Leaf){Get-Content -LiteralPath $p -Tail 25}
   }
 }
 foreach($proc in @(Probe-Engine $engine)){
   # Only our disposable, freshly started renderer. No system dialog, setup
   # process, or supervisor is ever dismissed by test code.
   if($proc.ProcessId -ne $hostProc.Id){
     $found=Get-CimInstance Win32_Process -Filter ('ProcessId = '+$proc.ProcessId)
     if($found -and $found.ExecutablePath -eq $engine){Stop-Process -Id $proc.ProcessId -ErrorAction SilentlyContinue}
   }
 }
}
