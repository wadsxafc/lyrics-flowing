[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $Dist,
    [switch] $StandardUserWorker,
    [string] $ResultDirectory,
    [ValidateSet("1.0.13","1.0.14")][string] $FromVersion = "1.0.14",
    [ValidatePattern("^\d+\.\d+\.\d+$")][string] $ToVersion = "1.0.15"
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Require([bool]$Check, [string]$What) {
    if (-not $Check) { throw $What }
}

function Write-Stage([string] $Phase) {
    "[{0:o}] QA stage: {1}" -f [DateTime]::UtcNow,$Phase
}

function Is-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Invoke-Native([string] $Path, [string] $Arguments, [int] $Seconds = 100) {
    $p = Start-Process -FilePath $Path -ArgumentList $Arguments -PassThru -WindowStyle Hidden
    if (-not $p.WaitForExit($Seconds * 1000)) {
        try { Stop-Process -Id $p.Id -ErrorAction Stop } catch {}
        throw 'An isolated installer process timed out.'
    }
    return $p.ExitCode
}

function Wait-For([scriptblock] $Check, [int] $Seconds, [string] $OnTimeout) {
    $until = [datetime]::UtcNow.AddSeconds($Seconds)
    do {
        if (& $Check) { return }
        Start-Sleep -Milliseconds 300
    } while ([datetime]::UtcNow -lt $until)
    throw $OnTimeout
}

function Verify-Installed([string] $Root, $FileHashes) {
    foreach ($member in $FileHashes.PSObject.Properties) {
        $p = Join-Path $Root ($member.Name.Replace('/','\'))
        Require (Test-Path -LiteralPath $p -PathType Leaf) ('Missing installed file: ' + $member.Name)
        $actual = (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant()
        Require ($actual -eq $member.Value) ('Installed payload digest mismatch: ' + $member.Name)
    }
}

function Get-FixtureEngine([string] $ExactPath) {
    return Get-CimInstance Win32_Process -Filter "Name = 'FloatingLyrics.exe'" |
        Where-Object { $_.ExecutablePath -eq $ExactPath }
}

function Invoke-WithoutInheritedProfile([string] $Exe, [string[]] $TestArguments,
    [string] $WorkingDirectory, [string] $User, [SecureString] $Password) {
    Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.ComponentModel;

public static class NativeSetupSmokeProcess
{
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    private struct StartupInfo {
        public int Size;
        public string Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public ushort ShowWindow, ReservedSize;
        public IntPtr ReservedBytes, StdIn, StdOut, StdErr;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateProcessWithLogonW(string user, string domain, IntPtr password,
        uint logonFlags, string application, StringBuilder command, uint creationFlags,
        IntPtr environment, string directory, ref StartupInfo startup, out ProcessInfo info);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError=true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetExitCodeProcess(IntPtr handle, out uint exitCode);
    [DllImport("kernel32.dll", SetLastError=true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(IntPtr handle);

    public static uint Run(string executable, string command, string workdir, string user, IntPtr password) {
        var startup = new StartupInfo();
        startup.Size = Marshal.SizeOf<StartupInfo>();
        // LOGON_WITH_PROFILE and a NULL environment construct a properly
        // scoped environment for the disposable user, not runneradmin's.
        if (!CreateProcessWithLogonW(user, Environment.MachineName, password, 1, executable,
            new StringBuilder(command), 0x08000000, IntPtr.Zero, workdir, ref startup, out var info))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            uint wait = WaitForSingleObject(info.Process, 540000);
            if (wait == 258) throw new TimeoutException("The native setup worker timed out.");
            if (wait != 0 || !GetExitCodeProcess(info.Process, out var code))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            return code;
        }
        finally {
            CloseHandle(info.Thread);
            CloseHandle(info.Process);
        }
    }
}
'@
    $command = '"' + $Exe + '" ' + ($TestArguments -join ' ')
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToGlobalAllocUnicode($Password)
    try {
        return [NativeSetupSmokeProcess]::Run($Exe, $command, $WorkingDirectory, $User, $ptr)
    }
    finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeGlobalAllocUnicode($ptr)
    }
}


# CI-only: Windows hosted runner, fresh unprivileged user; never run against a working install.
# This supplements, rather than replaces, b319d04 tools/setup/test_windows.ps1.
# No current Windows installation or registry outside the generated account is in scope.
function Run-StandardUserChecks {
    Require (-not (Is-Administrator)) 'Native validation requires a standard Windows user.'
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name.Split('\')[-1]
    Require ($identity -match '^ficiqa[0-9a-f]{8}$') 'Only the generated disposable CI user is supported.'
    $homeRoot = [Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)
    $local = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
    $start = [Environment]::GetFolderPath([Environment+SpecialFolder]::Programs)
    $prefix = [IO.Path]::GetFullPath($homeRoot).TrimEnd('\') + '\'
    Require ((Split-Path $homeRoot -Leaf) -match '^ficiqa[0-9a-f]{8}(?:[.-].*)?$') 'Wrong test profile.'
    Require ($local.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase) -and $start.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)) 'Unknown Known Folder root.'
    Require ([Version]$ToVersion -gt [Version]$FromVersion) 'Not a forward upgrade.'
    $programs = Join-Path $local 'Programs'
    $root = Join-Path $programs 'FloatingLyrics'
    $appProfile = Join-Path $local 'FloatingLyrics-Branch-20261219'
    $arp = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\FiciFloatingLyrics'
    $exe = Join-Path $root 'FloatingLyrics.exe'
    $engine = Join-Path $root 'engine\FloatingLyrics.exe'
    $uninstall = Join-Path $root 'Uninstall.exe'
    $info = Join-Path $root 'build-info.json'
    $oldSetup = Join-Path $Dist "FloatingLyrics-$FromVersion-win64-Setup.exe"
    $setup = Join-Path $Dist "FloatingLyrics-$ToVersion-win64-Setup.exe"
    $reference = Get-Content -LiteralPath (Join-Path $Dist 'engine-manifest.json') -Raw | ConvertFrom-Json
    Write-Stage 'verify setup bytes and fresh standard-user profile'
    $old = @{
        '1.0.13' = @('9cab7df509a206ee1aaa518606322ff4a767bf9f160a2ddbc00d5dc45c8bbaf8', 101670610, 'c1d692c9b12fc34a4541f715b7d2c1b9d6cc5ecc')
        '1.0.14' = @('4261a9f6ccfa1ebd5d2f350c87b306c5e42e52a89c14f547abaa1b1871e2e1e0', 101679664, 'e0f064b61adfe3f64a79f99a3fa0a838806d6200')
    }[$FromVersion]
    Require ((Get-FileHash -LiteralPath $oldSetup).Hash -eq $old[0] -and (Get-Item -LiteralPath $oldSetup).Length -eq $old[1]) 'The source package is not the pinned legacy release.'
    Require ((Get-FileHash -LiteralPath $setup).Hash -eq $reference.setupSHA256) 'The candidate differs from its fresh build manifest.'
    Require ((-not (Test-Path -LiteralPath $root)) -and (-not (Test-Path -LiteralPath $arp))) 'The account is not fresh.'

    # Reproduce the reported uninstall leftovers: a nonempty target, no ARP, no ownership receipt.
    $outsideLeaf = 'unknown-content-' + [guid]::NewGuid().ToString('N') + '.txt'
    $outside = Join-Path $root $outsideLeaf
    [void][IO.Directory]::CreateDirectory($root)
    [IO.File]::WriteAllText($outside, 'Unknown leftover: keep this file in place.')
    $outsideHash = (Get-FileHash -LiteralPath $outside).Hash
    Write-Stage 'unknown directory refusal: start candidate Setup'
    Require ((Invoke-Native $setup '/S' 150) -ne 0) 'Setup silently adopted an unknown directory.'
    Require ((Get-FileHash -LiteralPath $outside).Hash -eq $outsideHash -and (-not (Test-Path -LiteralPath $arp))) 'Unknown installation was touched or registered.'
    [IO.File]::Delete($outside)
    [IO.Directory]::Delete($root, $false) # empty-check; never recurse
    'PASS: unknown uninstall residue was neither adopted nor erased.'

    Write-Stage "fresh install of pinned legacy $FromVersion"
    Require ((Invoke-Native $oldSetup '/S' 150) -eq 0) 'Installation of the actual legacy release failed.'
    $before = Get-ItemProperty -LiteralPath $arp
    Require ($before.DisplayVersion -ceq $FromVersion -and $before.InstallLocation -eq $root -and $before.UninstallString -ceq ('"' + $uninstall + '"')) 'The legacy Windows registration did not point to its expected fixed target.'
    Require ((Get-Content -Raw -LiteralPath $info | ConvertFrom-Json).commit -ceq $old[2]) 'Wrong legacy application commit.'
    $oldEngineHash = (Get-FileHash -LiteralPath $engine).Hash
    $oldInfoHash = (Get-FileHash -LiteralPath $info).Hash
    # Three real schema files: window settings and album crop share the same
    # JSON file. The other two are the app's hashed LRC and alignment records.
    $lrcDir = Join-Path $appProfile 'local-lyrics'
    $alignmentDir = Join-Path $appProfile 'lyric-alignment'
    New-Item -ItemType Directory -Path $appProfile, $lrcDir, $alignmentDir -Force | Out-Null
    $songKey = 'demo|夜航|浮词演示'
    $bytes = [Text.Encoding]::UTF8.GetBytes($songKey)
    $songHash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
    $windowState = Join-Path $appProfile 'window-state.json'
    $lyricsFile = Join-Path $lrcDir ($songHash + '.lrc')
    $offsetFile = Join-Path $alignmentDir ($songHash + '.offset')
    '{"bounds":{"x":25,"y":30,"width":820,"height":510},"maximized":false,"alwaysOnTop":false,"closeHintShown":true,"backdrop":"soft","lyricLayout":"edge","coverPans":{"demo:cover":{"x":31.25,"y":62.5}}}' |
        Set-Content -LiteralPath $windowState -Encoding utf8NoBOM
    ('[00:01.00]Synthetic setup-test lyrics' + [Environment]::NewLine + '[00:02.00]Preserved') |
        Set-Content -LiteralPath $lyricsFile -Encoding utf8NoBOM
    '200' | Set-Content -LiteralPath $offsetFile -Encoding ascii
    $profileFiles = @($windowState, $lyricsFile, $offsetFile)
    $profileHashes = @{}
    foreach ($path in $profileFiles) { $profileHashes[$path] = (Get-FileHash -LiteralPath $path).Hash }


    $leaf = 'synthetic-user-file-' + [guid]::NewGuid().ToString('N') + '.txt'
    $unknown = Join-Path $root $leaf
    [IO.File]::WriteAllText($unknown, 'Do not lose this file during an upgrade.')
    $unknownHash = (Get-FileHash -LiteralPath $unknown).Hash

    # FILE_READ_ATTRIBUTES alone does not register a sharing restriction.
    # Demonstrate that each new lock actually denies the capability under test
    # before drawing any conclusion from the installer. Probes never rename/delete.
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class QAFloatingLyricsDirectory {
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true, ExactSpelling=true)]
    public static extern SafeFileHandle CreateFileW(string p, uint a, uint share, IntPtr s, uint disp, uint flags, IntPtr t);
    public static int Probe(string p,uint access,uint flags) {
        using (var h=CreateFileW(p,access,7,IntPtr.Zero,3,flags,IntPtr.Zero)) {
            int error=Marshal.GetLastWin32Error();
            return h.IsInvalid ? error : 0;
        }
    }
    [DllImport("user32.dll", ExactSpelling=true)]
    public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll", ExactSpelling=true)]
    public static extern bool IsWindowVisible(IntPtr hWnd);
}
'@
    function Require-OldFiles([string] $Case) {
        $reg = Get-ItemProperty -LiteralPath $arp
        Require ($reg.DisplayVersion -eq $FromVersion -and $reg.InstallLocation -eq $root -and
            (Get-FileHash -LiteralPath $engine).Hash -eq $oldEngineHash -and
            (Get-FileHash -LiteralPath $info).Hash -eq $oldInfoHash -and
            (Get-FileHash -LiteralPath $unknown).Hash -eq $unknownHash) "Previous installation was changed during $Case."
    }
    $dirFlags = 0x02000000 # FILE_FLAG_BACKUP_SEMANTICS opens an actual directory.
    Require (([QAFloatingLyricsDirectory]::Probe($root,0x10000,$dirFlags)) -eq 0) 'The original directory is already unavailable to its own standard-user worker.'
    $lock = [QAFloatingLyricsDirectory]::CreateFileW($root,1,3,[IntPtr]::Zero,3,$dirFlags,[IntPtr]::Zero) # FILE_LIST_DIRECTORY, no FILE_SHARE_DELETE
    Require (-not $lock.IsInvalid) 'Could not obtain the directory listing handle.'
    try {
        $denied = [QAFloatingLyricsDirectory]::Probe($root,0x10000,$dirFlags) # DELETE access required for rename; never rename or delete.
        Require ($denied -eq 32) "Lock witness mismatch: a DELETE-access-only open returned $denied instead of a sharing violation."
        Write-Stage 'directory sharing violation: start candidate Setup'
        $code = Invoke-Native $setup '/S' 175
        Require ($code -eq 32) "Installer did not return its explicit busy code for a genuinely locked directory (exit $code)."
        Require-OldFiles 'a directory sharing violation'
        foreach ($p in $profileFiles) { Require ((Get-FileHash -LiteralPath $p).Hash -eq $profileHashes[$p]) 'Failure modified a profile sentinel.' }
    } finally { $lock.Dispose() }
    Require (([QAFloatingLyricsDirectory]::Probe($root,0x10000,$dirFlags)) -eq 0) 'Directory handle was not released at the end of the fixture.'
    'PASS: directory DELETE-access probe reported sharing violation 32; Setup refused and all prior files survived.'

    if ($FromVersion -ceq '1.0.14') {
        $readHandle = [IO.File]::Open($engine,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
        try {
            $denied = [QAFloatingLyricsDirectory]::Probe($engine,0x40000000,128) # GENERIC_WRITE attempt with no data modification.
            Require ($denied -eq 32) "Engine write probe returned $denied instead of sharing violation 32."
            Write-Stage 'installed engine file lock: start candidate Setup'
            $code = Invoke-Native $setup '/S' 175
            Require ($code -eq 32) "Setup did not refuse a genuinely locked installed engine file (exit $code)."
            Require-OldFiles 'an executable-file sharing violation'
            foreach ($p in $profileFiles) { Require ((Get-FileHash -LiteralPath $p).Hash -eq $profileHashes[$p]) 'A file-lock refusal modified a profile sentinel.' }
        } finally { $readHandle.Dispose() }
        'PASS: independently held engine file denied a write-access probe, and Setup preserved the old install and profile.'

        # Launch the actual installed legacy app, not a dummy mutex. Scope the
        # window/cleanup to the exact process path of this disposable test user.
        $oldLauncher = $null
        $oldStateBytes = [IO.File]::ReadAllBytes($windowState)
        $oldLog = Join-Path $appProfile 'logs\main.log'
        try {
            Write-Stage 'launch and hide the actual pinned 1.0.14 renderer'
            $oldLauncher = Start-Process -FilePath $exe -ArgumentList '--demo --verbose' -PassThru -WindowStyle Hidden
            Wait-For {
                $children = @(Get-FixtureEngine $engine | Where-Object { $_.ParentProcessId -eq $oldLauncher.Id })
                if ($children.Count -ne 1 -or -not (Test-Path -LiteralPath $oldLog)) { return $false }
                $proc = Get-Process -Id $children[0].ProcessId -ErrorAction SilentlyContinue
                return ($null -ne $proc -and $proc.MainWindowHandle -ne [IntPtr]::Zero -and
                    (Get-Content -LiteralPath $oldLog -Raw).Contains('renderer ready'))
            } 65 'The actual 1.0.14 launcher never produced the expected Electron demo/window.'
            $oldChild = @(Get-FixtureEngine $engine | Where-Object { $_.ParentProcessId -eq $oldLauncher.Id })[0]
            $oldProc = Get-Process -Id $oldChild.ProcessId
            $oldHwnd = $oldProc.MainWindowHandle
            Require ($oldHwnd -ne [IntPtr]::Zero) 'UI witness does not belong to the installed legacy engine.'
            [void][QAFloatingLyricsDirectory]::ShowWindowAsync($oldHwnd,0)
            Wait-For { -not [QAFloatingLyricsDirectory]::IsWindowVisible($oldHwnd) } 10 'Unable to establish the hidden-window legacy fixture.'
            $realGuard = [Threading.Mutex]::OpenExisting('Local\FiciFloatingLyrics_InstalledSession')
            $realGuard.Dispose() # only the original launcher now holds the guard
            Write-Stage 'running legacy app: start candidate Setup'
            $code = Invoke-Native $setup '/S' 175
            Require ($code -eq 32) "Setup did not refuse the genuinely running, hidden installed legacy app (exit $code)."
            $again = @(Get-FixtureEngine $engine | Where-Object { $_.ProcessId -eq $oldChild.ProcessId })
            $oldLauncher.Refresh()
            Require ($again.Count -eq 1 -and -not $oldLauncher.HasExited) 'Setup terminated or replaced the running legacy app.'
            Require-OldFiles 'a running legacy application'
            foreach ($p in @($lyricsFile,$offsetFile)) { Require ((Get-FileHash -LiteralPath $p).Hash -eq $profileHashes[$p]) 'A running-app refusal modified lyrics or alignment.' }
            'PASS: real 1.0.14 app remained running and hidden; Setup refused instead of replacing or stopping it.'
        } finally {
            if ($null -ne $oldLauncher) {
                foreach ($p in @(Get-FixtureEngine $engine)) {
                    $seen = Get-CimInstance Win32_Process -Filter ("ProcessId = " + $p.ProcessId)
                    if ($null -ne $seen -and $seen.ExecutablePath -eq $engine) {
                        Stop-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
                    }
                }
                Wait-For { @(Get-FixtureEngine $engine).Count -eq 0 } 25 'The disposable legacy demo has not exited.'
                Require ($oldLauncher.WaitForExit(10000)) 'Legacy launcher did not release its native running guard.'
            }
            # The demo may legitimately save its own window geometry. Restore
            # this isolated synthetic input before testing byte-preserving upgrade.
            [IO.File]::WriteAllBytes($windowState,$oldStateBytes)
        }
    }

    # No call to the legacy uninstaller. An ordinary user detects the legacy registered app
    # and upgrades it directly in one Setup invocation.
    Write-Stage "direct $FromVersion to $ToVersion installation"
    Require ((Invoke-Native $setup '/S' 195) -eq 0) 'Direct upgrade failed; no uninstall or target cleanup is allowed.'
    Write-Stage 'verify the receipt, installed file digests and profile data'
    $reg = Get-ItemProperty -LiteralPath $arp
    Require ($reg.DisplayVersion -ceq $ToVersion -and $reg.InstallLocation -eq $root -and $reg.UninstallString -ceq ('"' + $uninstall + '"')) 'The updated uninstall entry points to the wrong version or location.'
    Require ((Get-Content -Raw -LiteralPath $info | ConvertFrom-Json).version -ceq $ToVersion) 'Build-info did not advance.'
    Require ((Get-Content -Raw -LiteralPath (Join-Path $root 'engine\resources\app\package.json') | ConvertFrom-Json).version -ceq $ToVersion) 'The active GUI app did not advance.'
    Require ((Test-Path -LiteralPath $uninstall -PathType Leaf) -and (Test-Path -LiteralPath (Join-Path $start '浮词（安装版）\浮词.lnk') -PathType Leaf)) 'Shortcut or uninstaller missing.'
    Verify-Installed $root $reference.files
    # The demo deliberately disables updates. Independently prove the installed artifact includes
    # the code and that it recognizes its real NSIS receipt, source stamp and location as managed.
    # Stock Electron-as-Node reads the receipt and starts only its own embedded Python on a synthetic pipe fixture.
    $probe = Join-Path ([IO.Path]::GetTempPath()) ('floating-update-identity-' + [guid]::NewGuid().ToString('N') + '.cjs')
    @'
const path=require('node:path');
const root=path.join(path.dirname(process.execPath),'resources','app','backend');
const {readIdentity}=require(path.join(root,'update-menu.js'));
const {managedInstall}=require(path.join(root,'verified-update.js'));
const id=readIdentity(process.execPath);
const eligible=exe=>managedInstall(process.platform,process.arch,true,exe,process.env.LOCALAPPDATA,id.commit,id.expected,id.marker);
if (!eligible(process.execPath) || eligible(path.join(process.env.TEMP,'portable','FloatingLyrics.exe'))) process.exit(11);
// Exercise the packaged binaries and native Windows stdin/stdout mode, not just
// Python on PATH or a stubbed event feed. These clock values are synthetic.
const {spawn}=require('node:child_process');
const {frameReader}=require(path.join(root,'ocr-push-frame.js'));
const python=path.join(root,'..','runtime','python','python.exe');
const wireRun='ab100000-0000-0000-0000-000000000001';
const pythonProgram=[
  'import os, sys, threading',
  'sys.path.insert(0, sys.argv[1])',
  'from ocr_pipe_push import OcrPipePush',
  'delivered = threading.Event()',
  'line_count = 0',
  'def forward(fd, data):',
  '    global line_count',
  '    n = os.write(fd, data)',
  '    line_count += bytes(data[:n]).count(bytes([10]))',
  '    if line_count == 2: delivered.set()',
  '    return n',
  'sender = OcrPipePush(sys.argv[2], sys.stdout.fileno(), forward)',
  'try:',
  '    assert sender.offer(dict(ok=True,stage="fast",uiEpoch=1,uiSurface=1,generation=1,observedAt=10000,',
  '         captureStartAt=9998,captureEndAt=10002,positionMs=61000,durationMs=180000,recognizer="digits-roi"))',
  '    assert delivered.wait(5), "native pipe did not deliver both frames"',
  'finally:',
  '    sender.close()',
  '    sender.thread.join(1)',
].join('\n');
const child=spawn(python,['-B','-u','-c',pythonProgram,root,wireRun],
                  {shell:false,windowsHide:true,stdio:['ignore','pipe','pipe']});
const frames=[];
let bad=false;
const reader=frameReader(f=>frames.push(f),()=>{bad=true;});
const timer=setTimeout(()=>{process.exitCode=12;try{child.kill();}catch{}},12000);
child.stdout.on('data',bytes=>reader.write(bytes));
child.stderr.on('data',bytes=>process.stderr.write(bytes));
child.once('error',err=>{clearTimeout(timer);console.error(err.message);process.exitCode=12;});
child.once('close',code=>{
  clearTimeout(timer);
  reader.close();
  if(code!==0||bad||frames.length!==2||frames[0].type!=='hello'||frames[0].run!==wireRun||
     frames[1].run!==wireRun||frames[1].type!=='evidence'||frames[1].sample.positionMs!==61000||
     frames[1].sample.generation!==1) process.exitCode=12;
});
'@ | Set-Content -LiteralPath $probe -Encoding utf8NoBOM
    $savedAsNode = [Environment]::GetEnvironmentVariable('ELECTRON_RUN_AS_NODE','Process')
    try {
        $env:ELECTRON_RUN_AS_NODE = '1'
        Write-Stage 'installed updater identity and embedded Python timing'
        Require ((Invoke-Native $engine ('"' + $probe + '"') 45) -eq 0) 'Installed engine failed its native updater-identity or actual packaged Python stdout/clock parser probe.'
    } finally {
        [Environment]::SetEnvironmentVariable('ELECTRON_RUN_AS_NODE',$savedAsNode,'Process')
        [IO.File]::Delete($probe)
    }
    foreach ($p in $profileFiles) { Require ((Get-FileHash -LiteralPath $p).Hash -eq $profileHashes[$p]) 'Direct upgrade modified a profile sentinel.' }
    $survivors = @(Get-ChildItem -LiteralPath $programs -Filter $leaf -Recurse -Force -File | Where-Object { (Get-FileHash -LiteralPath $_.FullName).Hash -eq $unknownHash })
    Require ($survivors.Count -gt 0) 'Neither the active installation nor its retained sibling backup contains the unknown user file.'
    "PASS: $FromVersion directly upgraded to $ToVersion; registration, installed payload, unknown files, window/crop/LRC/offset all verified."
    'PASS: native installed Electron recognized its updater receipt and parsed real stdout timing from its bundled Windows Python.'
    $log = Join-Path $appProfile 'logs\main.log'
    $priorLog = if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Raw } else { '' }
    $previousRunAsNode = [Environment]::GetEnvironmentVariable('ELECTRON_RUN_AS_NODE', 'Process')
    $launcher = $null
    try {
        $env:ELECTRON_RUN_AS_NODE = '1'
        Write-Stage 'start the upgraded real Electron GUI and verify retained state'
        $launcher = Start-Process -FilePath $exe -ArgumentList '--demo --verbose' -PassThru -WindowStyle Hidden
        Wait-For {
            if (-not (Test-Path -LiteralPath $log)) { return $false }
            $message = Get-Content -LiteralPath $log -Raw
            if ($priorLog -and $message.StartsWith($priorLog,[StringComparison]::Ordinal)) {
                $message = $message.Substring($priorLog.Length)
            }
            return ($message.Contains('demo driver started') -and $message.Contains('renderer ready'))
        } 60 'The installed Electron demo never reported its real renderer ready.'
        Require (@(Get-FixtureEngine $engine).Count -gt 0) 'Cannot locate the exact installed engine process.'
        Require ($env:ELECTRON_RUN_AS_NODE -eq '1') 'The launcher must not change its parent process environment.'
        'PASS: installed GUI launcher starts the native Electron demo despite an inherited Node-only variable.'

    }
    finally {
        [Environment]::SetEnvironmentVariable('ELECTRON_RUN_AS_NODE', $previousRunAsNode, 'Process')
        # This test owns only this engine, started in a new disposable Windows
        # account. Never terminate by a broad name or touch other applications.
        $fixture = @(Get-FixtureEngine $engine)
        foreach ($p in $fixture) {
            $current = Get-CimInstance Win32_Process -Filter ("ProcessId = " + $p.ProcessId)
            if ($null -ne $current -and $current.ExecutablePath -eq $engine) {
                Stop-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
            }
        }
        Wait-For { @(Get-FixtureEngine $engine).Count -eq 0 } 25 'The isolated demo has not exited.'
        if ($null -ne $launcher) { Require ($launcher.WaitForExit(10000)) 'The installed launcher did not release its running-instance guard.' }
    }


    $afterState = Get-Content -Raw -LiteralPath $windowState | ConvertFrom-Json
    Require ($afterState.lyricLayout -eq 'edge' -and $afterState.backdrop -eq 'soft' -and $afterState.coverPans.'demo:cover'.x -eq 31.25) 'A real restart lost the preferences/crop.'
    foreach ($p in @($lyricsFile,$offsetFile)) { Require ((Get-FileHash -LiteralPath $p).Hash -eq $profileHashes[$p]) 'A real restart lost local lyrics/alignment data.' }
    'PASS: the upgraded real Electron renderer launched and retained user-owned state.'
    if ($FromVersion -ceq '1.0.14') {
        Write-Stage 'forward bridge: verified automatic download, then ordinary Windows Shell/open'
        $bridgeEvidence = @{}
        if ($StandardUserWorker) { $bridgeEvidence.EvidenceDirectory = Join-Path $ResultDirectory 'forward-bridge' }
        & (Join-Path $Dist 'test_update_menu_e2e.ps1') -Dist $Dist -FromVersion $ToVersion -NextVersion '1.0.16' @bridgeEvidence
    }
}

if ($StandardUserWorker) {
    $tokenName = [Security.Principal.WindowsIdentity]::GetCurrent().Name.Split('\')[-1]
    Require ($tokenName -match '^ficiqa[0-9a-f]{8}$') 'Worker mode is restricted to the disposable CI user.'
    $testResult = Join-Path $ResultDirectory 'native-setup-result.txt'
    try {
        [IO.File]::WriteAllText($testResult,'',[Text.UTF8Encoding]::new($false))
        Run-StandardUserChecks | ForEach-Object {
            [IO.File]::AppendAllText($testResult,([string]$_ + [Environment]::NewLine),[Text.UTF8Encoding]::new($false))
        }
        exit 0
    }
    catch {
        [IO.File]::AppendAllText($testResult,('FAIL: ' + $_.Exception.Message + [Environment]::NewLine),[Text.UTF8Encoding]::new($false))
        exit 1
    }
}

Require ($env:GITHUB_ACTIONS -eq 'true' -and $env:RUNNER_ENVIRONMENT -eq 'github-hosted') 'This script only creates its disposable account on a GitHub-hosted runner.'
if (-not (Is-Administrator)) {
    Run-StandardUserChecks
    exit 0
}

$user = 'ficiqa' + [guid]::NewGuid().ToString('N').Substring(0, 8)
$stage = Join-Path ([Environment]::GetEnvironmentVariable('PUBLIC')) ('fici-setup-qa-' + [guid]::NewGuid().ToString('N'))
$result = Join-Path $stage 'result'
New-Item -ItemType Directory -Path $stage, $result | Out-Null
Copy-Item -LiteralPath (Join-Path $Dist "FloatingLyrics-$FromVersion-win64-Setup.exe"), (Join-Path $Dist "FloatingLyrics-$ToVersion-win64-Setup.exe") -Destination $stage
Copy-Item -LiteralPath (Join-Path $Dist 'engine-manifest.json') -Destination $stage
if ($FromVersion -ceq '1.0.14') {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'test_update_menu_e2e.ps1') -Destination $stage
    Copy-Item -LiteralPath (Join-Path $Dist 'FloatingLyrics-1.0.16-win64-Setup.exe'), (Join-Path $Dist 'next-engine-manifest.json') -Destination $stage
}
Copy-Item -LiteralPath $PSCommandPath -Destination (Join-Path $stage 'test_windows.ps1')
$password = ConvertTo-SecureString ('F!9a' + [guid]::NewGuid().ToString('N')) -AsPlainText -Force
$null = New-LocalUser -Name $user -Password $password -AccountNeverExpires -UserMayNotChangePassword
$account = "$env:COMPUTERNAME\$user"
try {
    & icacls.exe $stage /grant "${account}:(OI)(CI)RX" | Out-Null
    Require ($LASTEXITCODE -eq 0) 'Could not grant the isolated account read access to the fixture.'
    & icacls.exe $result /grant "${account}:(OI)(CI)M" | Out-Null
    Require ($LASTEXITCODE -eq 0) 'Could not grant the isolated account write access to results.'
    $workerFile = Join-Path $stage 'test_windows.ps1'
    $workerArguments = @('-NoLogo', '-NoProfile', '-NonInteractive', '-File', ('"' + $workerFile + '"'), '-Dist', ('"' + $stage + '"'), '-StandardUserWorker', '-FromVersion', $FromVersion, '-ToVersion', $ToVersion, '-ResultDirectory', ('"' + $result + '"'))
    $workerExit = $null
    $testResult = Join-Path $result 'native-setup-result.txt'
    try {
        $workerExit = Invoke-WithoutInheritedProfile (Get-Process -Id $PID).Path $workerArguments $stage $user $password
    } finally {
        # Keep independent stage evidence even when the outer native wait throws.
        if (Test-Path -LiteralPath $testResult -PathType Leaf) {
            Get-Content -LiteralPath $testResult -ErrorAction SilentlyContinue |
                ForEach-Object { '[Windows QA] ' + $_ }
        } else { '[Windows QA] Worker did not create a result file.' }
        if ($null -eq $workerExit -or $workerExit -ne 0) {
            $bridge = Join-Path $result 'forward-bridge'
            foreach ($name in 'trace.jsonl','broker-phases.jsonl','shell-denied.json','shell-accepted.json','setup-exit.json') {
                $log = Join-Path $bridge $name
                if (Test-Path -LiteralPath $log -PathType Leaf) {
                    Get-Content -LiteralPath $log -Tail 30 -ErrorAction SilentlyContinue |
                        ForEach-Object { '[Windows QA ' + $name + '] ' + $_ }
                }
            }
        }
    }
    Require (Test-Path -LiteralPath $testResult -PathType Leaf) 'The standard-user worker did not write a result.'
    Require ($workerExit -eq 0) 'Standard-user native upgrade validation failed.'
}
finally {
    Remove-LocalUser -Name $user -ErrorAction SilentlyContinue
}
