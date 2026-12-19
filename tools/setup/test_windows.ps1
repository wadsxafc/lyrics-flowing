[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $Dist,
    [switch] $StandardUserWorker,
    [string] $ResultDirectory
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Require([bool]$Check, [string]$What) {
    if (-not $Check) { throw $What }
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

function Run-StandardUserChecks {
    Require (-not (Is-Administrator)) 'Native validation must run as a standard user.'
    $local = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
    $start = [Environment]::GetFolderPath([Environment+SpecialFolder]::Programs)
    $homeRoot = [Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)
    Require (-not [string]::IsNullOrWhiteSpace($homeRoot)) 'The standard-user profile could not be loaded.'
    $homePrefix = [IO.Path]::GetFullPath($homeRoot).TrimEnd('\') + '\'
    Require ($local.StartsWith($homePrefix, [StringComparison]::OrdinalIgnoreCase) -and
        $start.StartsWith($homePrefix, [StringComparison]::OrdinalIgnoreCase)) 'The isolated Known Folders do not belong to this login profile.'
    if ($StandardUserWorker) {
        Require ((Split-Path -Path $homeRoot -Leaf) -match '^ficiqa[0-9a-f]{8}(?:[.-].*)?$') 'The loaded profile is not the disposable Windows account.'
    }
    $root = Join-Path $local 'Programs\FloatingLyrics'
    $appProfile = Join-Path $local 'FloatingLyrics-Branch-20261219'
    $arp = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\FiciFloatingLyrics'
    $exe = Join-Path $root 'FloatingLyrics.exe'
    $engine = Join-Path $root 'engine\FloatingLyrics.exe'
    $uninstall = Join-Path $root 'Uninstall.exe'
    $reference = Get-Content -LiteralPath (Join-Path $Dist 'engine-manifest.json') -Raw | ConvertFrom-Json
    $setup = Join-Path $Dist 'FloatingLyrics-1.0.14-win64-Setup.exe'
    $oldSetup = Join-Path $Dist 'FloatingLyrics-1.0.13-win64-Setup.exe'
    Require ((Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash.ToLowerInvariant() -eq $reference.setupSHA256) 'The setup executable does not match the build manifest.'
    Require (-not (Test-Path -LiteralPath $root)) 'The isolated profile is not clean.'
    Require (-not (Test-Path -LiteralPath $arp)) 'The isolated registry is not clean.'

    Require ((Get-Item -LiteralPath $oldSetup).Length -eq 101670610 -and
        (Get-FileHash -LiteralPath $oldSetup -Algorithm SHA256).Hash -eq
        '9cab7df509a206ee1aaa518606322ff4a767bf9f160a2ddbc00d5dc45c8bbaf8') 'The prior public setup ZIP/EXE reference changed.'
    Require ((Invoke-Native $oldSetup '/S' 150) -eq 0) 'Could not install the public v1.0.13 as the same standard user.'
    Require ((Get-ItemProperty -LiteralPath $arp).DisplayVersion -eq '1.0.13') 'Wrong old setup registration.'
    Require (Test-Path -LiteralPath $uninstall -PathType Leaf) 'The v1.0.13 uninstaller is missing.'
    $oldEngineHash = (Get-FileHash -LiteralPath $engine).Hash
    $oldUninstallerHash = (Get-FileHash -LiteralPath $uninstall).Hash
    $oldBuildInfo = Get-Content -LiteralPath (Join-Path $root 'build-info.json') -Raw | ConvertFrom-Json
    Require ($oldBuildInfo.commit -eq 'c1d692c9b12fc34a4541f715b7d2c1b9d6cc5ecc') 'Wrong v1.0.13 application commit.'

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

    $upgradeRefused = Invoke-Native $setup '/S'
    Require ($upgradeRefused -eq 1638) 'v1.0.14 must refuse an existing v1.0.13 install rather than overwrite it.'
    Require ((Get-ItemProperty -LiteralPath $arp).DisplayVersion -eq '1.0.13' -and
        (Get-FileHash -LiteralPath $engine).Hash -eq $oldEngineHash -and
        (Get-FileHash -LiteralPath $uninstall).Hash -eq $oldUninstallerHash) 'The refused upgrade changed old installation files or registration.'
    $null = Invoke-Native $uninstall '/S'
    Wait-For { (-not (Test-Path -LiteralPath $arp)) -and (-not (Test-Path -LiteralPath $root)) } 35 'The old setup did not uninstall completely.'
    foreach ($path in $profileFiles) {
        Require ((Get-FileHash -LiteralPath $path).Hash -eq $profileHashes[$path]) 'Old uninstall modified the actual profile fixtures.'
    }
    'PASS: v1.0.14 blocks overwrite; the real v1.0.13 uninstaller preserves settings, crop, local LRC and alignment.'

    $outside = Join-Path ([IO.Path]::GetTempPath()) ('fici-no-install-here-' + [guid]::NewGuid().ToString('N'))
    $code = Invoke-Native $setup ('/S /D=' + $outside)
    Require ($code -eq 0) 'Standard-user installation did not return success.'
    Require (-not (Test-Path -LiteralPath $outside)) 'A /D override escaped the fixed per-user directory.'
    Require (Test-Path -LiteralPath $uninstall -PathType Leaf) 'The uninstaller executable is missing.'
    $registration = Get-ItemProperty -LiteralPath $arp
    Require ($registration.DisplayVersion -eq '1.0.14' -and $registration.InstallLocation -eq $root) 'Incorrect per-user Add/Remove Programs registration.'
    Require (Test-Path -LiteralPath (Join-Path $start '浮词（安装版）\浮词.lnk')) 'The current-user Start menu shortcut is missing.'
    Verify-Installed $root $reference.files
    foreach ($path in $profileFiles) {
        Require ((Get-FileHash -LiteralPath $path).Hash -eq $profileHashes[$path]) 'New setup modified the existing profile fixtures.'
    }
    'PASS: standard-user v1.0.14 setup verifies every installed payload and preserves exact profile bytes.'

    $extra = Join-Path $root 'engine\native-test-unknown-file.txt'
    'preserve unexpected file' | Set-Content -LiteralPath $extra -Encoding ascii
    $extraHash = (Get-FileHash -LiteralPath $extra).Hash
    $log = Join-Path $appProfile 'logs\main.log'
    Require (-not (Test-Path -LiteralPath $log)) 'The demo log should not already exist.'
    $previousRunAsNode = [Environment]::GetEnvironmentVariable('ELECTRON_RUN_AS_NODE', 'Process')
    $launcher = $null
    try {
        $env:ELECTRON_RUN_AS_NODE = '1'
        $launcher = Start-Process -FilePath $exe -ArgumentList '--demo --verbose' -PassThru -WindowStyle Hidden
        Wait-For {
            if (-not (Test-Path -LiteralPath $log)) { return $false }
            $message = Get-Content -LiteralPath $log -Raw
            return ($message.Contains('demo driver started') -and $message.Contains('renderer ready'))
        } 60 'The installed Electron demo never reported its real renderer ready.'
        Require (@(Get-FixtureEngine $engine).Count -gt 0) 'Cannot locate the exact installed engine process.'
        Require ($env:ELECTRON_RUN_AS_NODE -eq '1') 'The launcher must not change its parent process environment.'
        'PASS: installed GUI launcher starts the native Electron demo despite an inherited Node-only variable.'

        # Same version cannot overwrite a running install. A running application
        # must also block uninstall without removing the engine or registration.
        $duplicate = Invoke-Native $setup '/S'
        Require ($duplicate -ne 0) 'A duplicate setup should stop without overwriting the installed version.'
        $uninstCode = Invoke-Native $uninstall ('/S _?=' + $root)
        Require ($uninstCode -eq 32) 'Running uninstall must refuse without changing the installed app.'
        Require (Test-Path -LiteralPath $engine -PathType Leaf) 'Running uninstall removed the live engine.'
        Require (Test-Path -LiteralPath $arp) 'Running uninstall removed the registration.'
        Verify-Installed $root $reference.files
        'PASS: duplicate setup and running uninstall leave the installed payload unchanged.'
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

    $null = Invoke-Native $uninstall '/S'
    Wait-For {
        (-not (Test-Path -LiteralPath $arp)) -and (-not (Test-Path -LiteralPath $engine))
    } 25 'The per-user uninstaller did not finish.'
    Require ((Get-FileHash -LiteralPath $extra).Hash -eq $extraHash) 'Unexpected content in the installation directory was touched.'
    # After the actual app has started, its state JSON may be serialized again
    # for window geometry. Assert the schema's actual preferences and crop plus
    # unchanged content of the two per-song records.
    $remainingState = Get-Content -LiteralPath $windowState -Raw | ConvertFrom-Json
    Require ($remainingState.lyricLayout -eq 'edge' -and $remainingState.backdrop -eq 'soft' -and
        $remainingState.coverPans.'demo:cover'.x -eq 31.25 -and $remainingState.coverPans.'demo:cover'.y -eq 62.5) 'The settings or per-cover crop changed.'
    foreach ($path in @($lyricsFile, $offsetFile)) {
        Require ((Get-FileHash -LiteralPath $path).Hash -eq $profileHashes[$path]) 'A per-song record was modified.'
    }
    Require (-not (Test-Path -LiteralPath (Join-Path $start '浮词（安装版）\浮词.lnk'))) 'Uninstall did not remove the shortcut.'
    'PASS: uninstall removes only managed app entries and preserves the profile and extra file.'
}

if ($StandardUserWorker) {
    $tokenName = [Security.Principal.WindowsIdentity]::GetCurrent().Name.Split('\')[-1]
    Require ($tokenName -match '^ficiqa[0-9a-f]{8}$') 'Worker mode is restricted to the disposable CI user.'
    $testResult = Join-Path $ResultDirectory 'native-setup-result.txt'
    try {
        $lines = @(Run-StandardUserChecks)
        $lines | Set-Content -LiteralPath $testResult -Encoding utf8
        exit 0
    }
    catch {
        ('FAIL: ' + $_.Exception.Message) | Set-Content -LiteralPath $testResult -Encoding utf8
        exit 1
    }
}

Require ($env:GITHUB_ACTIONS -eq 'true') 'This script only creates its disposable account on a GitHub-hosted runner.'
if (-not (Is-Administrator)) {
    Run-StandardUserChecks
    exit 0
}

$user = 'ficiqa' + [guid]::NewGuid().ToString('N').Substring(0, 8)
$stage = Join-Path ([Environment]::GetEnvironmentVariable('PUBLIC')) ('fici-setup-qa-' + [guid]::NewGuid().ToString('N'))
$result = Join-Path $stage 'result'
New-Item -ItemType Directory -Path $stage, $result | Out-Null
Copy-Item -LiteralPath (Join-Path $Dist 'FloatingLyrics-1.0.13-win64-Setup.exe'), (Join-Path $Dist 'FloatingLyrics-1.0.14-win64-Setup.exe') -Destination $stage
Copy-Item -LiteralPath (Join-Path $Dist 'engine-manifest.json') -Destination $stage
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
    $workerArguments = @('-NoLogo', '-NoProfile', '-NonInteractive', '-File', ('"' + $workerFile + '"'), '-Dist', ('"' + $stage + '"'), '-StandardUserWorker', '-ResultDirectory', ('"' + $result + '"'))
    $workerExit = Invoke-WithoutInheritedProfile (Get-Process -Id $PID).Path $workerArguments $stage $user $password
    $testResult = Join-Path $result 'native-setup-result.txt'
    Require (Test-Path -LiteralPath $testResult) 'The standard-user worker did not write a result.'
    Get-Content -LiteralPath $testResult
    Require ($workerExit -eq 0) 'Standard-user native validation failed.'
}
finally {
    Remove-LocalUser -Name $user -ErrorAction SilentlyContinue
}
