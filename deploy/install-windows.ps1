# claude-bridge Windows installer (Scheduled Task).
#
# ASCII ONLY - do not add smart quotes, em dashes, arrows, or any other
# non-ASCII character to this file. PowerShell reads .ps1 files as the system
# ANSI code page (cp1252) unless there is a BOM, and a stray unicode character
# silently corrupts strings or breaks parsing.
#
# Usage, from the repo root of a clone of this repository:
#   powershell -ExecutionPolicy Bypass -File deploy\install-windows.ps1 -Key <shared key>
#   powershell -ExecutionPolicy Bypass -File deploy\install-windows.ps1 -Key <key> -RepoRoot C:\Users\me\code
#   powershell -ExecutionPolicy Bypass -File deploy\install-windows.ps1 -Uninstall
#
# SECURITY: this daemon executes Claude Code turns on this machine for anyone
# who knows the shared key. That is remote code execution by design. It must
# only ever listen on a private network (Tailscale or an equivalent VPN). The
# installer never binds 0.0.0.0.
#
# Schedule choice: the task is registered with -AtLogOn, not -AtStartup. A
# startup task has to run as SYSTEM or with stored credentials, and the Claude
# Code CLI needs your own user profile (its login session lives there). The
# installer also starts the task immediately. After a reboot that leaves the
# machine at the lock screen with nobody logged on, start it by hand with:
#   Start-ScheduledTask -TaskName ClaudeBridge

param(
    [string]$Key,
    [string]$RepoRoot = "",
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"
$TaskName = "ClaudeBridge"
$StateDir = Join-Path $env:USERPROFILE ".claude-bridge"
$ConfigPath = Join-Path $StateDir "config.json"

# ---------- uninstall ----------
if ($Uninstall) {
    Write-Host "Uninstalling scheduled task $TaskName ..."
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Host "Task removed."
    Write-Host "Config and logs were left in $StateDir (delete manually if you want them gone)."
    exit 0
}

if (-not $Key) {
    Write-Host "ERROR: -Key is required." -ForegroundColor Red
    Write-Host "  Paste the shared key printed by the installer on your first machine, e.g."
    Write-Host "    powershell -ExecutionPolicy Bypass -File deploy\install-windows.ps1 -Key <shared key>"
    Write-Host "  If this is your first machine, generate one:"
    Write-Host "    node -e ""console.log(require('crypto').randomBytes(24).toString('hex'))"""
    exit 1
}

# ---------- resolve node ----------
$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
    Write-Host "ERROR: 'node' was not found on PATH." -ForegroundColor Red
    Write-Host "  Install Node.js 18 or newer from https://nodejs.org and open a new"
    Write-Host "  PowerShell window so PATH is refreshed, then re-run this script."
    exit 1
}
$NodePath = $NodeCmd.Source

# ---------- resolve the daemon (relative to this script, never hardcoded) ----------
$DaemonPath = Join-Path $PSScriptRoot "..\bridge\daemon.js"
if (-not (Test-Path $DaemonPath)) {
    Write-Host "ERROR: daemon.js not found at $DaemonPath" -ForegroundColor Red
    Write-Host "  Run this script from inside a full clone of the repository:"
    Write-Host "    git clone <repo-url>"
    Write-Host "    powershell -ExecutionPolicy Bypass -File <repo>\deploy\install-windows.ps1 -Key <key>"
    exit 1
}
$DaemonPath = (Resolve-Path $DaemonPath).Path

# ---------- resolve the claude CLI ----------
# Pin the absolute path into config.json: a scheduled task does not get the
# same PATH as your interactive shell, so runtime resolution can fail.
$ClaudePath = $null
$NativeClaude = Join-Path $env:USERPROFILE ".local\bin\claude.exe"
if (Test-Path $NativeClaude) {
    $ClaudePath = (Resolve-Path $NativeClaude).Path
} else {
    $ClaudeCmd = Get-Command claude -ErrorAction SilentlyContinue
    if ($ClaudeCmd -and $ClaudeCmd.Source) {
        $ClaudePath = $ClaudeCmd.Source
    }
}
if (-not $ClaudePath) {
    Write-Host "ERROR: the Claude Code CLI ('claude') was not found." -ForegroundColor Red
    Write-Host "  Install it:  npm install -g @anthropic-ai/claude-code"
    Write-Host "  Then run 'claude' once in this account and sign in - the daemon"
    Write-Host "  cannot log in for you."
    exit 1
}

# ---------- allowed roots ----------
# Blast-radius default. A turn runs with --dangerously-skip-permissions inside
# allowedRoots, so defaulting to the whole user profile would expose ssh keys,
# cloud credentials and browser data to any machine holding the shared key.
if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
    $defaultRoot = Join-Path $env:USERPROFILE "projects"
    if (Test-Path $defaultRoot) {
        $RepoRoot = $defaultRoot
        Write-Host "No -RepoRoot given; defaulting to $RepoRoot"
    } else {
        Write-Host "ERROR: no -RepoRoot given and $defaultRoot does not exist." -ForegroundColor Red
        Write-Host "Pass the directory this machine should allow remote turns in, e.g.:"
        Write-Host "  -RepoRoot C:\Users\you\code"
        Write-Host "Use -RepoRoot $env:USERPROFILE only if you accept that remote turns"
        Write-Host "can read and write everything in your profile, including credentials."
        exit 1
    }
}

if (-not (Test-Path $RepoRoot)) {
    Write-Host "ERROR: -RepoRoot does not exist: $RepoRoot" -ForegroundColor Red
    exit 1
}
$RepoRoot = (Resolve-Path $RepoRoot).Path

# ---------- config ----------
if (-not (Test-Path $StateDir)) {
    New-Item -ItemType Directory -Path $StateDir | Out-Null
}

if (Test-Path $ConfigPath) {
    Write-Host "Config already exists, keeping it as-is: $ConfigPath"
    try {
        $Existing = Get-Content -Path $ConfigPath -Raw | ConvertFrom-Json
        if ($Existing.key) { $Key = $Existing.key }
    } catch {
        Write-Host "WARNING: could not parse $ConfigPath - fix it or delete it and re-run." -ForegroundColor Yellow
    }
} else {
    # ConvertTo-Json escapes the backslashes in Windows paths for us.
    $Config = [ordered]@{
        port             = 4747
        bind             = "TAILSCALE"
        key              = $Key
        allowedRoots     = @($RepoRoot)
        claudePath       = $ClaudePath
        permissionArgs   = @("--dangerously-skip-permissions")
        defaultModel     = $null
        maxTurnMs        = 5400000
        rotateWarnTokens = 100000
    }
    $Config | ConvertTo-Json -Depth 4 | Set-Content -Path $ConfigPath -Encoding ASCII
    Write-Host "Wrote new config: $ConfigPath"
}

# ---------- scheduled task ----------
# Use the ScheduledTasks cmdlets rather than schtasks.exe: the /tr string has
# its own quoting layer that breaks on paths with spaces (C:\Program Files\...).
# The cmdlets take the executable and its arguments as separate values.
Write-Host "Registering scheduled task $TaskName ..."
$Action = New-ScheduledTaskAction -Execute $NodePath -Argument ('"' + $DaemonPath + '"')
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$Settings = New-ScheduledTaskSettingsSet `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Force | Out-Null

Write-Host "Starting task ..."
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
Start-ScheduledTask -TaskName $TaskName

# ---------- health check ----------
# We call /health without the auth header. Every route on the daemon requires
# the header, so a 401 proves the daemon is alive and enforcing auth.
Start-Sleep -Seconds 2

function Test-BridgeHealth {
    param([string]$HostAddr)
    $Url = "http://" + $HostAddr + ":4747/health"
    if ($PSVersionTable.PSVersion.Major -ge 7) {
        try {
            $Resp = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 5 -SkipHttpErrorCheck
            return [int]$Resp.StatusCode
        } catch {
            return 0
        }
    } else {
        try {
            $Resp = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 5
            return [int]$Resp.StatusCode
        } catch {
            if ($_.Exception.Response) {
                return [int]$_.Exception.Response.StatusCode.value__
            }
            return 0
        }
    }
}

# bind=TAILSCALE means the daemon listens on the tailnet IP, so try that first.
$TsIp = $null
$TsCmd = Get-Command tailscale -ErrorAction SilentlyContinue
if ($TsCmd) {
    $TsIp = (& $TsCmd.Source ip -4 2>$null | Select-Object -First 1)
    if ($TsIp) { $TsIp = $TsIp.Trim() }
}

$Status = 0
$CheckedHost = $null
if ($TsIp) {
    $Status = Test-BridgeHealth -HostAddr $TsIp
    $CheckedHost = $TsIp
}
if ($Status -eq 0) {
    $Status = Test-BridgeHealth -HostAddr "127.0.0.1"
    if ($Status -ne 0) { $CheckedHost = "127.0.0.1" }
}

Write-Host ""
if ($Status -eq 401 -or $Status -eq 200) {
    Write-Host ("OK: daemon is alive on " + $CheckedHost + ":4747 (HTTP " + $Status + "; 401 means auth is enforced).")
} else {
    Write-Host "WARNING: no response on the Tailscale IP or 127.0.0.1:4747." -ForegroundColor Yellow
    Write-Host "  The config binds to the private-network (Tailscale) IPv4 address."
    Write-Host "  If Tailscale is not running the daemon falls back to 127.0.0.1 and"
    Write-Host "  the other machine will not be able to reach it."
    Write-Host "  Log        : $StateDir\daemon.log"
    Write-Host "  Task state : Get-ScheduledTaskInfo -TaskName $TaskName"
    Write-Host "  Retry      : Start-ScheduledTask -TaskName $TaskName"
}

if ($CheckedHost) {
    $BaseUrl = "http://" + $CheckedHost + ":4747"
} else {
    $BaseUrl = "http://<this-machine-private-ip>:4747"
}

Write-Host ""
Write-Host "============================================================"
Write-Host "claude-bridge is installed on this machine."
Write-Host ""
Write-Host "  Task    : $TaskName (runs at logon)"
Write-Host "  Node    : $NodePath"
Write-Host "  Daemon  : $DaemonPath"
Write-Host "  Claude  : $ClaudePath"
Write-Host "  Config  : $ConfigPath"
Write-Host "  Roots   : $RepoRoot"
Write-Host "  URL     : $BaseUrl"
Write-Host ""
Write-Host "SHARED KEY (same key on every machine in your bridge):"
Write-Host ""
Write-Host "    $Key"
Write-Host ""
Write-Host "Next steps"
Write-Host "  1. Install the bridge on your other machine with this same key:"
Write-Host "       macOS   : bash deploy/install-macos.sh --key $Key"
Write-Host "       Linux   : bash deploy/install-linux.sh --key $Key"
Write-Host "       Windows : powershell -ExecutionPolicy Bypass -File deploy\install-windows.ps1 -Key $Key"
Write-Host "  2. On each machine create the client config so your local Claude Code"
Write-Host "     sessions know where to dispatch work. On this machine that file is"
Write-Host "     $StateDir\client.json :"
Write-Host ""
Write-Host "       {"
Write-Host ("         ""key"": """ + $Key + """,")
Write-Host "         ""machines"": {"
Write-Host ("           ""workstation"": """ + $BaseUrl + """,")
Write-Host "           ""laptop"": ""http://<other-machine-private-ip>:4747"""
Write-Host "         }"
Write-Host "       }"
Write-Host ""
Write-Host "     The machine names are yours to choose. Use private-network IPs"
Write-Host "     (run 'tailscale ip -4' on each machine), never a public address."
Write-Host "  3. Verify from the other machine:"
Write-Host "       node bridge/client.js health <machine-name>"
Write-Host ""
Write-Host "SECURITY: this daemon runs Claude Code turns with permission prompts"
Write-Host "disabled. Anyone holding the key can execute code as you. Keep the key"
Write-Host "secret and keep the daemon on a private network only."
Write-Host "============================================================"
