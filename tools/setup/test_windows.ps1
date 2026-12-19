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

function Run-StandardUserChecks {
    Require (-not (Is-Administrator)) 'Native validation must run as a standard user.'
    $local = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
    $start = [Environment]::GetFolderPath([Environment+SpecialFolder]::Programs)
    $root = Join-Path $local 'Programs\FloatingLyrics'
    $appProfile = Join-Path $local 'FloatingLyrics-Branch-20261219'
    $arp = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\FiciFloatingLyrics'
    $exe = Join-Path $root 'FloatingLyrics.exe'
    $engine = Join-Path $root 'engine\FloatingLyrics.exe'
    $uninstall = Join-Path $root 'Uninstall.exe'
    $reference = Get-Content -LiteralPath (Join-Path $Dist 'engine-manifest.json') -Raw | ConvertFrom-Json
    $setup = Join-Path $Dist 'FloatingLyrics-1.0.13-win64-Setup.exe'
    Require ((Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash.ToLowerInvariant() -eq $reference.setupSHA256) 'The setup executable does not match the build manifest.'
    Require (-not (Test-Path -LiteralPath $root)) 'The isolated profile is not clean.'
    Require (-not (Test-Path -LiteralPath $arp)) 'The isolated registry is not clean.'

    New-Item -ItemType Directory -Path $appProfile -Force | Out-Null
    $profileMarker = Join-Path $appProfile 'native-test-profile-kept.txt'
    'preserve isolated profile' | Set-Content -LiteralPath $profileMarker -Encoding ascii
    $profileHash = (Get-FileHash -LiteralPath $profileMarker).Hash
    $outside = Join-Path ([IO.Path]::GetTempPath()) ('fici-no-install-here-' + [guid]::NewGuid().ToString('N'))
    $code = Invoke-Native $setup ('/S /D=' + $outside)
    Require ($code -eq 0) 'Standard-user installation did not return success.'
    Require (-not (Test-Path -LiteralPath $outside)) 'A /D override escaped the fixed per-user directory.'
    Require (Test-Path -LiteralPath $uninstall -PathType Leaf) 'The uninstaller executable is missing.'
    $registration = Get-ItemProperty -LiteralPath $arp
    Require ($registration.DisplayVersion -eq '1.0.13' -and $registration.InstallLocation -eq $root) 'Incorrect per-user Add/Remove Programs registration.'
    Require (Test-Path -LiteralPath (Join-Path $start '浮词（安装版）\浮词.lnk')) 'The current-user Start menu shortcut is missing.'
    Verify-Installed $root $reference.files
    'PASS: standard-user setup and all installed payload digests.'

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
        $uninstCode = Invoke-Native $uninstall '/S'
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
    Require ((Get-FileHash -LiteralPath $profileMarker).Hash -eq $profileHash) 'Uninstall changed the preserved profile.'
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
Copy-Item -LiteralPath (Join-Path $Dist 'FloatingLyrics-1.0.13-win64-Setup.exe') -Destination $stage
Copy-Item -LiteralPath (Join-Path $Dist 'engine-manifest.json') -Destination $stage
Copy-Item -LiteralPath $PSCommandPath -Destination (Join-Path $stage 'test_windows.ps1')
$password = ConvertTo-SecureString ('F!9a' + [guid]::NewGuid().ToString('N')) -AsPlainText -Force
$null = New-LocalUser -Name $user -Password $password -AccountNeverExpires -UserMayNotChangePassword
$account = "$env:COMPUTERNAME\$user"
$credential = [PSCredential]::new($account, $password)
try {
    & icacls.exe $stage /grant "${account}:(OI)(CI)RX" | Out-Null
    Require ($LASTEXITCODE -eq 0) 'Could not grant the isolated account read access to the fixture.'
    & icacls.exe $result /grant "${account}:(OI)(CI)M" | Out-Null
    Require ($LASTEXITCODE -eq 0) 'Could not grant the isolated account write access to results.'
    $workerFile = Join-Path $stage 'test_windows.ps1'
    $workerArguments = @('-NoLogo', '-NoProfile', '-NonInteractive', '-File', ('"' + $workerFile + '"'), '-Dist', ('"' + $stage + '"'), '-StandardUserWorker', '-ResultDirectory', ('"' + $result + '"'))
    $worker = Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList $workerArguments -Credential $credential -LoadUserProfile -PassThru -WindowStyle Hidden -WorkingDirectory $stage
    Require ($worker.WaitForExit(540000)) 'Standard-user worker timed out on the disposable runner.'
    $testResult = Join-Path $result 'native-setup-result.txt'
    Require (Test-Path -LiteralPath $testResult) 'The standard-user worker did not write a result.'
    Get-Content -LiteralPath $testResult
    Require ($worker.ExitCode -eq 0) 'Standard-user native validation failed.'
}
finally {
    Remove-LocalUser -Name $user -ErrorAction SilentlyContinue
}
