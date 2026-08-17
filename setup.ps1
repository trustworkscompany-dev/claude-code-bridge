# Claude OPP setup -- the single command you run on each machine (Windows).
#
#   .\setup.ps1                     set up THIS machine (machine 1), then print one
#                                   line to run on the other machine
#   .\setup.ps1 -Join <blob>        set up this machine and pair it with the machine
#                                   that printed <blob>
#   .\setup.ps1 -Peer <blob>        finish pairing back on machine 1 (no install)
#   .\setup.ps1 -RepoRoot <dir>     directory remote turns are allowed to touch
#                                   (default: %USERPROFILE%\projects)
#   .\setup.ps1 -Key <hex>          use an existing shared key instead of a new one
#   .\setup.ps1 -Name <name>        name other machines will use for this one
#                                   (default: this machine's short hostname)
#   .\setup.ps1 -Uninstall          remove the service from this machine
#   .\setup.ps1 -Help               this text
#
# On macOS and Linux use setup.sh instead.
#
# SECURITY: the daemon this installs runs Claude Code turns with permission
# prompts disabled. Anyone holding the shared key can execute code as you. Keep
# the key secret and keep the daemon on a private network (Tailscale or similar).

[CmdletBinding()]
param(
    [string]$Join = "",
    [string]$Peer = "",
    [string]$RepoRoot = "",
    [string]$Key = "",
    [string]$Name = "",
    [switch]$Uninstall,
    [switch]$Help
)

# ASCII ONLY - do not add smart quotes, em dashes, arrows, or any other
# non-ASCII character to this file. PowerShell reads .ps1 files as the system
# ANSI code page (cp1252) unless there is a BOM, and a stray unicode character
# silently corrupts strings or breaks parsing. (Kept below the param block on
# purpose: Usage() prints the leading comment block, and this note is for
# maintainers, not users.)

$ErrorActionPreference = "Stop"

$ScriptDir = $PSScriptRoot
if (-not $ScriptDir) { $ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path }

$StateDir = Join-Path $env:USERPROFILE ".claude-bridge"
$Config = Join-Path $StateDir "config.json"
$ClientConfig = Join-Path $StateDir "client.json"
$ClaudeProbeTimeout = 120
$VerifyTurnTimeout = 180

function Say([string]$Text = "") { Write-Host $Text }
function Hr() { Say "------------------------------------------------------------" }
function SayErr([string]$Text = "") { [Console]::Error.WriteLine($Text) }

function Usage() {
    # Print the comment block at the top of this file.
    $self = $PSCommandPath
    if (-not $self) { $self = Join-Path $ScriptDir "setup.ps1" }
    $lines = Get-Content -LiteralPath $self -ErrorAction SilentlyContinue
    if (-not $lines) { return }
    foreach ($line in $lines) {
        if ($line -match '^#') {
            Say ($line -replace '^# ?', '')
        } else {
            break
        }
    }
}

# ---------------------------------------------------------------- arguments --
if ($Help) { Usage; exit 0 }

$Mode = "setup"
$Blob = ""

if ($Join -and $Peer) {
    SayErr "ERROR: pass either -Join or -Peer, not both."
    SayErr "Run '.\setup.ps1 -Help' to see every option."
    exit 1
}
if ($PSBoundParameters.ContainsKey("Join")) {
    $Mode = "join"
    $Blob = $Join
    if (-not $Blob) {
        SayErr "ERROR: -Join needs the blob that machine 1 printed."
        SayErr "  It looks like:  .\setup.ps1 -Join eyJrIjoi...."
        exit 1
    }
}
if ($PSBoundParameters.ContainsKey("Peer")) {
    $Mode = "peer"
    $Blob = $Peer
    if (-not $Blob) {
        SayErr "ERROR: -Peer needs the blob that machine 2 printed."
        SayErr "  It looks like:  .\setup.ps1 -Peer eyJrIjoi...."
        exit 1
    }
}
if ($PSBoundParameters.ContainsKey("RepoRoot") -and -not $RepoRoot) {
    SayErr "ERROR: -RepoRoot needs a directory, e.g. -RepoRoot `"$env:USERPROFILE\code`""
    exit 1
}
if ($PSBoundParameters.ContainsKey("Key") -and -not $Key) {
    SayErr "ERROR: -Key needs a value (the shared key from your other machine)"
    exit 1
}
if ($PSBoundParameters.ContainsKey("Name") -and -not $Name) {
    SayErr "ERROR: -Name needs a value, e.g. -Name laptop"
    exit 1
}
if ($Uninstall) { $Mode = "uninstall" }

# ------------------------------------------------------------------ helpers --
# setup.sh needs a scratch directory because curl writes response bodies to
# files; here Invoke-WebRequest hands them back in memory, so nothing is
# written outside ~/.claude-bridge. This stays as the single cleanup hook so
# every exit path has one place to tidy up.
$script:TmpDirSetup = ""
function Remove-SetupTemp() {
    if ($script:TmpDirSetup -and (Test-Path -LiteralPath $script:TmpDirSetup)) {
        Remove-Item -LiteralPath $script:TmpDirSetup -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# Invoke-Bridge <url> <key> [-Method POST -Body <json>] -- returns a hashtable
# with Code (0 when nothing answered at all) and Body.
function Invoke-Bridge {
    param(
        [string]$Url,
        [string]$BridgeKey,
        [string]$Method = "GET",
        [string]$Body = $null,
        [int]$TimeoutSec = 15
    )
    $headers = @{ "x-bridge-key" = $BridgeKey }
    $params = @{
        Uri             = $Url
        Headers         = $headers
        Method          = $Method
        TimeoutSec      = $TimeoutSec
        UseBasicParsing = $true
    }
    if ($Body -ne $null -and $Body -ne "") {
        $params["Body"] = [System.Text.Encoding]::UTF8.GetBytes($Body)
        $params["ContentType"] = "application/json"
    }
    try {
        $resp = Invoke-WebRequest @params
        return @{ Code = [int]$resp.StatusCode; Body = [string]$resp.Content }
    } catch {
        $ex = $_.Exception
        if ($ex.Response) {
            $code = 0
            try { $code = [int]$ex.Response.StatusCode.value__ } catch { $code = 0 }
            $body = ""
            try {
                $stream = $ex.Response.GetResponseStream()
                $reader = New-Object System.IO.StreamReader($stream)
                $body = $reader.ReadToEnd()
                $reader.Close()
            } catch { $body = "" }
            return @{ Code = $code; Body = $body }
        }
        return @{ Code = 0; Body = "" }
    }
}

function Get-ShortHostname() {
    $h = $env:COMPUTERNAME
    if (-not $h) { $h = [System.Net.Dns]::GetHostName() }
    if (-not $h) { $h = "machine" }
    # client.json keys are typed by humans on the command line; keep them tame.
    $h = $h.ToLowerInvariant()
    $h = ($h -replace '[^a-z0-9._-]', '-')
    $h = ($h -replace '-+$', '')
    $h = ($h -replace '^-+', '')
    if (-not $h) { $h = "machine" }
    return $h
}

function Get-TailscaleBin() {
    $cmd = Get-Command tailscale -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { return $cmd.Source }
    # Standard Windows install location: the CLI is not always on PATH.
    $bases = @($env:ProgramFiles, ${env:ProgramFiles(x86)})
    foreach ($b in $bases) {
        if (-not $b) { continue }
        $c = Join-Path $b "Tailscale\tailscale.exe"
        if (Test-Path -LiteralPath $c) { return $c }
    }
    return $null
}

function Get-PrivateIp() {
    $ts = Get-TailscaleBin
    if (-not $ts) { return $null }
    try {
        $out = & $ts ip -4 2>$null | Select-Object -First 1
    } catch { return $null }
    if ($out) { return ([string]$out).Trim() }
    return $null
}

# Cfg-Field <file> <key> -- returns "" if absent. Throws if the file is unreadable.
function Cfg-Field {
    param([string]$File, [string]$Field)
    $raw = Get-Content -LiteralPath $File -Raw
    $c = $raw | ConvertFrom-Json
    $v = $c.$Field
    if ($null -eq $v) { return "" }
    if ($v -is [System.Array]) {
        if ($v.Length) { return [string]$v[0] }
        return ""
    }
    return [string]$v
}

# Json-Field <text> <key> -- same, for small response bodies. Never throws.
function Json-Field {
    param([string]$Text, [string]$Field)
    if (-not $Text) { return "" }
    try { $c = $Text | ConvertFrom-Json } catch { return "" }
    if ($null -eq $c) { return "" }
    try { $v = $c.$Field } catch { return "" }
    if ($null -eq $v) { return "" }
    return [string]$v
}

# JSON string escaping that matches what JSON.stringify emits for the plain
# ASCII values a blob carries (keys, http URLs, machine names, Windows paths).
function ConvertTo-JsonStringLiteral {
    param([string]$Value)
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append('"')
    foreach ($ch in $Value.ToCharArray()) {
        $code = [int]$ch
        switch ($ch) {
            '"'  { [void]$sb.Append('\"'); continue }
            '\'  { [void]$sb.Append('\\'); continue }
            "`b" { [void]$sb.Append('\b'); continue }
            "`f" { [void]$sb.Append('\f'); continue }
            "`n" { [void]$sb.Append('\n'); continue }
            "`r" { [void]$sb.Append('\r'); continue }
            "`t" { [void]$sb.Append('\t'); continue }
            default {
                if ($code -lt 32) {
                    [void]$sb.Append('\u' + $code.ToString('x4'))
                } else {
                    [void]$sb.Append($ch)
                }
            }
        }
    }
    [void]$sb.Append('"')
    return $sb.ToString()
}

# Blob-Encode <key> <url> <name> [allowedRoot]
# Byte-identical to setup.sh: base64 of the compact JSON {"k":..,"u":..,"n":..}
# with an optional trailing "r", in that exact key order, UTF-8 encoded.
function Blob-Encode {
    param([string]$BKey, [string]$BUrl, [string]$BName, [string]$BRoot = "")
    $json = "{" +
        '"k":' + (ConvertTo-JsonStringLiteral $BKey) + "," +
        '"u":' + (ConvertTo-JsonStringLiteral $BUrl) + "," +
        '"n":' + (ConvertTo-JsonStringLiteral $BName)
    if ($BRoot) {
        $json += "," + '"r":' + (ConvertTo-JsonStringLiteral $BRoot)
    }
    $json += "}"
    return [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($json))
}

# Blob-Decode <blob> -- returns a hashtable with K, U, N, R, or explains on
# stderr and exits 1.
function Blob-Decode {
    param([string]$Raw)
    $raw = ([string]$Raw).Trim()
    # Node's Buffer.from(x, "base64") is lenient about whitespace and padding;
    # [Convert]::FromBase64String is not. Normalise so the same paste works.
    $clean = ($raw -replace '\s', '')
    $rem = $clean.Length % 4
    if ($rem -eq 2) { $clean += "==" }
    elseif ($rem -eq 3) { $clean += "=" }
    elseif ($rem -eq 1) { $clean = $clean.Substring(0, $clean.Length - 1) }

    $json = ""
    try {
        $bytes = [Convert]::FromBase64String($clean)
        $json = [System.Text.Encoding]::UTF8.GetString($bytes)
    } catch {
        $json = ""
    }

    $o = $null
    if ($json) {
        try { $o = $json | ConvertFrom-Json } catch { $o = $null }
    }
    if ($null -eq $o -or -not ($o -is [System.Management.Automation.PSCustomObject])) {
        SayErr "The pairing blob is not valid. It did not decode to JSON."
        # Keep the preview printable: a bad paste decodes to arbitrary bytes.
        $preview = ""
        if ($json.Length -gt 80) { $preview = $json.Substring(0, 80) } else { $preview = $json }
        $preview = ($preview -replace '[^\x20-\x7E]', '.')
        SayErr ("It decoded to: " + (ConvertTo-JsonStringLiteral $preview))
        SayErr "Copy the WHOLE single line the other machine printed, with no"
        SayErr "line breaks and nothing else around it."
        exit 1
    }

    $missing = @()
    foreach ($f in @("k", "u", "n")) {
        $v = $o.$f
        if (($null -eq $v) -or (-not ($v -is [string])) -or ($v -eq "")) { $missing += $f }
    }
    if ($missing.Count) {
        SayErr ("The pairing blob decoded but is missing: " + ($missing -join ", "))
        SayErr "It must carry the shared key (k), the peer URL (u) and the peer name (n)."
        SayErr "Re-run setup on the other machine and copy its line again."
        exit 1
    }
    if ($o.u -notmatch '^https?://') {
        SayErr ("The pairing blob has a URL that is not http(s): " + $o.u)
        exit 1
    }
    $r = ""
    if ((@($o.PSObject.Properties.Name) -contains "r") -and $o.r) { $r = [string]$o.r }
    return @{ K = [string]$o.k; U = [string]$o.u; N = [string]$o.n; R = $r }
}

function Get-InstallerPath() {
    return (Join-Path $ScriptDir "deploy\install-windows.ps1")
}

# --------------------------------------------------------------- uninstall ---
if ($Mode -eq "uninstall") {
    if (-not $env:OS -or $env:OS -ne "Windows_NT") {
        SayErr "ERROR: -Uninstall on this platform is not handled by setup.ps1."
        SayErr "  macOS / Linux:  ./setup.sh --uninstall"
        Remove-SetupTemp
        exit 1
    }
    $installer = Get-InstallerPath
    if (-not (Test-Path -LiteralPath $installer)) {
        SayErr "ERROR: installer not found at $installer"
        Remove-SetupTemp
        exit 1
    }
    & powershell -ExecutionPolicy Bypass -File $installer -Uninstall
    $rc = $LASTEXITCODE
    Remove-SetupTemp
    exit $rc
}

# ---------------------------------------------------------------- preflight --
# Every check runs before anything is written, and every failure is reported in
# one pass with the exact command that fixes it.
$script:FailCount = 0
$script:FailText = ""
$script:WarnText = ""

function Add-Fail([string]$Text) {
    $script:FailCount = $script:FailCount + 1
    $script:FailText = $script:FailText + $Text + "`n"
}
function Add-Warn([string]$Text) {
    $script:WarnText = $script:WarnText + $Text + "`n"
}

function Indent([string]$Text, [string]$Pad = "  ") {
    if (-not $Text) { return "" }
    $out = ""
    foreach ($line in ($Text -split "`n")) {
        if ($line -eq "" ) { continue }
        $out += $Pad + $line + "`n"
    }
    return $out
}

$script:Platform = ""
$script:PrivateIp = ""

# ------------------------------------------------------------ install hints --
# A failed check prints the actual commands for THIS machine, not a bare URL.
# setup.sh has to detect a package manager first because Linux has several;
# here the platform is always Windows, so winget is the one to name, with the
# no-winget path spelled out beside it.

function Get-DocPointer() {
    return @"
  Every step, with the command that proves it worked: docs/PREREQUISITES.md
  or let Claude Code do it for you: see SETUP-WITH-CLAUDE.md
"@
}

function Get-NodeHint() {
    return @"
  Install it:  winget install OpenJS.NodeJS.LTS
  or download the Windows installer (LTS) from https://nodejs.org
  or with nvm-windows: nvm install 20
"@
}

function Get-ClaudeHint() {
    return @"
  Install it:  npm install -g @anthropic-ai/claude-code
  Then sign in. This part needs a human -- no script and no agent can do
  it for you:
      claude
      /login          (a browser opens; finish the sign-in there)
  Prove it works:  claude -p "say OK"
  ('claude auth status' can report a stale "logged in" -- do not trust it.)
"@
}

function Get-TailscaleHint() {
    return @"
      winget install --id tailscale.tailscale
      tailscale up
  No winget? Download the installer from https://tailscale.com/download/windows
  and run it, then 'tailscale up' from a new PowerShell window.
  'tailscale up' opens a browser to authenticate; a human must finish it.
"@
}

function Preflight() {
    Say "Preflight"

    # --- platform ---
    if ($env:OS -eq "Windows_NT") {
        $script:Platform = "windows"
        Say "  [ok]   platform             Windows"
    } else {
        Say "  [FAIL] platform             not Windows"
        Add-Fail @"
platform: setup.ps1 handles Windows only.
  On macOS or Linux run instead, from a terminal in this folder:
      ./setup.sh
  On anything else, run the daemon yourself: node bridge/daemon.js
"@
    }

    # --- node ---
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $nodeCmd) {
        Say "  [FAIL] node                 not found on PATH"
        Add-Fail @"
node: 'node' is not on your PATH.
  The bridge needs Node.js 18 or newer.
$(Get-NodeHint)
  Then open a NEW PowerShell window so PATH is refreshed and re-run .\setup.ps1
$(Get-DocPointer)
"@
    } else {
        $nodeBin = $nodeCmd.Source
        $nodeVer = ""
        try { $nodeVer = (& node -v 2>$null | Select-Object -First 1) } catch { $nodeVer = "" }
        $nodeVer = ([string]$nodeVer).Trim()
        $nodeMajor = ""
        if ($nodeVer -match '^v?(\d+)') { $nodeMajor = $Matches[1] }
        if (-not $nodeMajor) {
            Say "  [FAIL] node                 could not read a version from 'node -v'"
            Add-Fail @"
node: 'node -v' printed "$nodeVer", which is not a version.
  Check that 'node' really is Node.js: Get-Command node; node -v
"@
        } elseif ([int]$nodeMajor -lt 18) {
            Say "  [FAIL] node                 $nodeVer (need 18 or newer)"
            Add-Fail @"
node: found $nodeVer, but the bridge needs Node 18 or newer.
  Upgrade it:  winget upgrade OpenJS.NodeJS.LTS
  or download the Windows installer (LTS) from https://nodejs.org
  or with nvm-windows: nvm install 20
  Then re-run .\setup.ps1 from a shell where 'node -v' shows the new version.
$(Get-DocPointer)
"@
        } else {
            Say "  [ok]   node                 $nodeVer at $nodeBin"
        }
    }

    # --- claude on PATH ---
    # Mirrors deploy\install-windows.ps1: the native installer drops claude.exe
    # in %USERPROFILE%\.local\bin, which is not always on PATH.
    $claudeBin = $null
    $nativeClaude = Join-Path $env:USERPROFILE ".local\bin\claude.exe"
    if (Test-Path -LiteralPath $nativeClaude) {
        $claudeBin = (Resolve-Path -LiteralPath $nativeClaude).Path
    } else {
        $claudeCmd = Get-Command claude -ErrorAction SilentlyContinue
        if ($claudeCmd -and $claudeCmd.Source) { $claudeBin = $claudeCmd.Source }
    }

    if (-not $claudeBin) {
        Say "  [FAIL] claude CLI            not found on PATH"
        Add-Fail @"
claude: the Claude Code CLI is not on your PATH.
$(Get-ClaudeHint)
  Then re-run .\setup.ps1
  (If you installed it with nvm-windows, use the same shell that has it loaded.)
$(Get-DocPointer)
"@
    } else {
        Say "  [ok]   claude CLI           $claudeBin"

        # --- claude ACTUALLY works ---
        # This is the whole point of the preflight. 'claude auth status' has been
        # observed reporting a stale "logged in" against credentials that fail on
        # every real turn, so the only trustworthy check is running a turn.
        $probe = Invoke-ClaudeProbe -ClaudeBin $claudeBin -TimeoutSec $ClaudeProbeTimeout
        if ($probe.Code -eq 0 -and $probe.Out) {
            Say "  [ok]   claude turn          runs (this machine is logged in)"
        } elseif ($probe.Code -eq 124) {
            Say "  [FAIL] claude turn          no answer in ${ClaudeProbeTimeout}s"
            Add-Fail @"
claude: 'claude -p "say OK"' did not finish in $ClaudeProbeTimeout seconds.
  Run it yourself and watch what happens:
      claude -p "say OK"
  A first run can sit waiting for a login prompt or a proxy. Fix whatever it is
  waiting on, then re-run .\setup.ps1
"@
        } else {
            Say ("  [FAIL] claude turn          failed (exit " + $probe.Code + ")")
            $probeLines = ""
            if ($probe.Out) {
                $probeLines = (($probe.Out -split "`r?`n" | Select-Object -First 8) | ForEach-Object { "      " + $_ }) -join "`n"
            }
            Add-Fail @"
claude: Claude Code is installed but could not complete a turn on this
  machine. The usual cause is that nobody is logged in here, or the saved
  login expired.
  Run:  claude
  then: /login          (a browser opens; a human must finish it)
  Then re-run this script.
  Note: 'claude auth status' can report a stale "logged in" and cannot be
  trusted -- only a real turn proves it, which is what this check does.
  What the probe printed:
$probeLines
"@
        }
    }

    # --- private network IP ---
    $script:PrivateIp = Get-PrivateIp
    if ($script:PrivateIp) {
        Say "  [ok]   private network IP   $($script:PrivateIp) (tailscale)"
    } else {
        $script:PrivateIp = ""
        Say "  [warn] private network IP   none found"
        Add-Warn @"
No private-network IPv4 address was found on this machine.
  What the bridge actually needs is one IP address your OTHER machine can
  reach over a private network. Without one the daemon falls back to binding
  127.0.0.1, the other machine cannot reach it, and pairing fails at the
  network step.
  Tailscale is the easy path, and it is what this script looks for -- but it
  is not the only one. Any private address both machines can reach works:
  WireGuard, ZeroTier, another VPN, or a plain LAN.
  Easiest fix -- install Tailscale on BOTH machines and sign both into the
  same account:
$(Get-TailscaleHint)
  Then confirm 'tailscale ip -4' prints an address on each machine, and
  re-run .\setup.ps1
  Already on some other private network? Skip Tailscale. In
      $Config
  set "bind" to this machine's private IP on that network, for example
      "bind": "192.168.1.42"
  and restart the daemon. The other machine must be able to reach it.
  Never work around this by binding 0.0.0.0: this daemon runs code on demand.
$(Get-DocPointer)
"@
    }

    Say ""
    if ($script:WarnText) {
        Say "Warnings"
        Write-Host (Indent $script:WarnText) -NoNewline
        Say ""
    }
    if ($script:FailCount -gt 0) {
        Hr
        Say "Setup stopped: $($script:FailCount) check(s) failed. Nothing was installed or changed."
        Hr
        Write-Host (Indent $script:FailText) -NoNewline
        Hr
        Say "Fix the above and run the same command again. It is safe to re-run."
        Remove-SetupTemp
        exit 1
    }
}

# Invoke-ClaudeProbe -- runs `claude -p "say OK"` with a hard timeout.
# Returns @{ Code = <exit code, or 124 when it had to be killed>; Out = <text> }.
# A background job is used because the call operator handles .exe, .cmd and
# .ps1 shims alike, and Wait-Job gives a reliable timeout.
function Invoke-ClaudeProbe {
    param([string]$ClaudeBin, [int]$TimeoutSec = 120)
    $sb = {
        param($bin)
        $text = ""
        try { $text = (& $bin -p "say OK" 2>&1 | Out-String) } catch { $text = ($_ | Out-String) }
        $code = $LASTEXITCODE
        if ($null -eq $code) { $code = 1 }
        [pscustomobject]@{ Code = [int]$code; Out = [string]$text }
    }
    $job = $null
    try {
        $job = Start-Job -ScriptBlock $sb -ArgumentList $ClaudeBin
    } catch {
        return @{ Code = 1; Out = "could not start the probe: " + $_.Exception.Message }
    }
    # Everything from here on is wrapped: the job subsystem itself can fail
    # (Receive-Job throws "The Persistence Path does not exist" when the user
    # profile is unusual, for one), and a probe that cannot run must degrade to
    # a readable message rather than dumping a PowerShell stack trace and
    # killing setup via $ErrorActionPreference = "Stop".
    try {
        $done = Wait-Job -Job $job -Timeout $TimeoutSec
        if (-not $done) {
            Stop-Job -Job $job -ErrorAction SilentlyContinue
            Remove-Job -Job $job -Force -ErrorAction SilentlyContinue
            return @{ Code = 124; Out = "" }
        }
        $result = Receive-Job -Job $job -ErrorAction SilentlyContinue
        Remove-Job -Job $job -Force -ErrorAction SilentlyContinue
        if ($result -is [System.Array]) { $result = $result | Select-Object -Last 1 }
        if ($null -eq $result) { return @{ Code = 1; Out = "" } }
        return @{ Code = [int]$result.Code; Out = [string]$result.Out }
    } catch {
        try { Remove-Job -Job $job -Force -ErrorAction SilentlyContinue } catch { }
        return @{ Code = 1; Out = ("could not read the probe result: " + $_.Exception.Message +
            "`nRun this by hand to check the login: claude -p ""say OK""") }
    }
}

# --------------------------------------------------------------- installer ---
function Run-Installer {
    param([string[]]$ExtraArgs = @())
    $installer = Get-InstallerPath
    if (-not (Test-Path -LiteralPath $installer)) {
        SayErr "ERROR: installer not found at $installer"
        SayErr "  setup.ps1 must be run from inside a full clone of the repository:"
        SayErr "    git clone <repo-url>; cd <repo>; .\setup.ps1"
        Remove-SetupTemp
        exit 1
    }

    $argList = @()
    $argList += $ExtraArgs
    if ($RepoRoot) {
        # deploy\install-windows.ps1 calls this flag -RepoRoot, not -Root.
        $argList += @("-RepoRoot", $RepoRoot)
    }

    # Echo the command, but redact the key: setup.ps1 always passes one (the
    # Windows installer requires it), so this line would otherwise print the
    # shared key on every single run.
    $shown = @()
    $redactNext = $false
    foreach ($a in $argList) {
        if ($redactNext) { $shown += "<key>"; $redactNext = $false; continue }
        if ($a -eq "-Key") { $redactNext = $true }
        $shown += $a
    }

    Say ""
    Hr
    Say ("Installing the daemon (deploy\install-windows.ps1 " + ($shown -join " ") + ")")
    Hr
    & powershell -ExecutionPolicy Bypass -File $installer @argList
    if ($LASTEXITCODE -ne 0) {
        SayErr ""
        SayErr "ERROR: the installer failed. Read its output above -- it names the exact"
        SayErr "problem (missing -RepoRoot, an existing config it refused to overwrite, or"
        SayErr "a task that would not start). Fix that and re-run this script."
        Remove-SetupTemp
        exit 1
    }
}

# deploy\install-windows.ps1 requires -Key (unlike the unix installers, which
# generate one when it is absent). Prefer an explicit -Key, then the key already
# in config.json, else mint a fresh one. Passing a key the installer will ignore
# is harmless: it keeps an existing config as-is either way.
function Resolve-InstallKey {
    if ($Key) { return $Key }
    if (Test-Path -LiteralPath $Config) {
        try {
            $existing = Cfg-Field $Config "key"
            if ($existing) { return $existing }
        } catch { }
    }
    $bytes = New-Object byte[] 24
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($bytes)
    return (($bytes | ForEach-Object { $_.ToString("x2") }) -join "")
}

# ------------------------------------------------------------- local config --
$script:LocalKey = ""
$script:LocalPort = ""
$script:LocalRoot = ""
$script:LocalHost = ""
$script:LocalUrl = ""

function Require-LocalConfig() {
    if (-not (Test-Path -LiteralPath $Config)) {
        SayErr "ERROR: no daemon config at $Config"
        SayErr "  This machine has not been set up yet. Run '.\setup.ps1' here first,"
        SayErr "  then come back and re-run this command."
        Remove-SetupTemp
        exit 1
    }
    try {
        $script:LocalKey = Cfg-Field $Config "key"
        $script:LocalPort = Cfg-Field $Config "port"
        $script:LocalRoot = Cfg-Field $Config "allowedRoots"
    } catch {
        SayErr ("ERROR: $Config could not be parsed as JSON: " + $_.Exception.Message)
        SayErr "  Fix the file by hand, or delete it and re-run '.\setup.ps1'."
        Remove-SetupTemp
        exit 1
    }
    if (-not $script:LocalPort) { $script:LocalPort = "4747" }
    if (-not $script:LocalKey) {
        SayErr "ERROR: $Config has no `"key`"."
        SayErr "  Add one and restart the daemon, or delete the file and re-run .\setup.ps1"
        Remove-SetupTemp
        exit 1
    }
    # Honour an explicit "bind" in config.json. Someone on WireGuard, a LAN, or
    # any non-Tailscale network is told (by this script's own Tailscale warning)
    # to pin "bind" to their private IP -- probing the Tailscale address here
    # would then report a failure against a daemon that is perfectly healthy.
    $LocalBind = Cfg-Field $Config "bind"
    if ((-not $LocalBind) -or ($LocalBind -eq "TAILSCALE")) {
        if ($script:PrivateIp) {
            $script:LocalHost = $script:PrivateIp
        } else {
            $script:LocalHost = "127.0.0.1"
        }
    } elseif ($LocalBind -eq "0.0.0.0") {
        # The daemon refuses this, but never advertise it as a reachable address.
        $script:LocalHost = "127.0.0.1"
    } else {
        $script:LocalHost = $LocalBind
    }
    $script:LocalUrl = "http://" + $script:LocalHost + ":" + $script:LocalPort
}

# ------------------------------------------------------------ client.json ----
function Merge-ClientConfig {
    param([string]$PeerName, [string]$PeerUrl, [string]$PeerKey)

    $machines = @{}
    $prev = $null
    if (Test-Path -LiteralPath $ClientConfig) {
        $raw = Get-Content -LiteralPath $ClientConfig -Raw
        $cfg = $null
        try { $cfg = $raw | ConvertFrom-Json } catch {
            SayErr ("ERROR: " + $ClientConfig + " exists but is not valid JSON: " + $_.Exception.Message)
            SayErr "  Fix or delete that file, then re-run this command."
            return $false
        }
        if ($cfg -and $cfg.key -and ([string]$cfg.key -ne $PeerKey)) {
            SayErr ("ERROR: " + $ClientConfig + " already holds a DIFFERENT shared key.")
            SayErr "  Every machine in one bridge must share exactly one key."
            SayErr ("  Existing key ends with: ..." + (Tail6 ([string]$cfg.key)))
            SayErr ("  New key ends with:      ..." + (Tail6 $PeerKey))
            SayErr "  Either re-run setup on the other machine using the existing key"
            SayErr ("  (.\setup.ps1 -Key <existing key>), or delete " + $ClientConfig)
            SayErr "  and re-pair every machine."
            return $false
        }
        if ($cfg -and $cfg.machines) {
            foreach ($p in $cfg.machines.PSObject.Properties) {
                $machines[$p.Name] = [string]$p.Value
            }
        }
        if ($machines.ContainsKey($PeerName)) { $prev = $machines[$PeerName] }
    }

    $machines[$PeerName] = $PeerUrl

    $out = [ordered]@{
        key      = $PeerKey
        machines = [ordered]@{}
    }
    foreach ($k in ($machines.Keys | Sort-Object)) { $out.machines[$k] = $machines[$k] }

    $dir = Split-Path -Parent $ClientConfig
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    $json = ($out | ConvertTo-Json -Depth 5)
    Set-Content -LiteralPath $ClientConfig -Value $json -Encoding ASCII
    Protect-UserOnly $ClientConfig

    if ($prev -and $prev -ne $PeerUrl) {
        Say ("Updated peer `"" + $PeerName + "`": " + $prev + " -> " + $PeerUrl)
    } elseif ($prev) {
        Say ("Peer `"" + $PeerName + "`" already pointed at " + $PeerUrl + " (unchanged).")
    } else {
        Say ("Added peer `"" + $PeerName + "`" -> " + $PeerUrl)
    }
    return $true
}

function Tail6([string]$Value) {
    if (-not $Value) { return "" }
    if ($Value.Length -le 6) { return $Value }
    return $Value.Substring($Value.Length - 6)
}

# The unix scripts chmod 600. NTFS has no mode bits, so strip inheritance and
# leave exactly the current user with access. Best effort: a failure here must
# not stop pairing.
function Protect-UserOnly([string]$Path) {
    try {
        $acl = Get-Acl -LiteralPath $Path
        $acl.SetAccessRuleProtection($true, $false)
        foreach ($rule in @($acl.Access)) { [void]$acl.RemoveAccessRule($rule) }
        $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
        $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
            $me, "FullControl", "Allow")
        $acl.AddAccessRule($rule)
        Set-Acl -LiteralPath $Path -AclObject $acl
    } catch {
        Say ("  (note: could not tighten permissions on " + $Path + " -- " + $_.Exception.Message + ")")
    }
}

# ----------------------------------------------------------- verification ----
# Test-LocalDaemon -- step (a)
function Test-LocalDaemon() {
    $r = Invoke-Bridge -Url ($script:LocalUrl + "/health") -BridgeKey $script:LocalKey
    switch ($r.Code) {
        200 {
            Say ("  [ok]   local daemon         " + $script:LocalUrl + " answered /health")
            return $true
        }
        401 {
            Say ("  [FAIL] local daemon         " + $script:LocalUrl + " rejected our own key (401)")
            Say "         Something else is listening on that port, or $Config was"
            Say "         edited after the daemon started."
            Say "         Fix: re-run .\setup.ps1, then check the daemon log:"
            Say ("           " + (Join-Path $StateDir "daemon.log"))
            return $false
        }
        default {
            Say ("  [FAIL] local daemon         nothing answered at " + $script:LocalUrl + " (code " + $r.Code + ")")
            Say "         Fix: Get-ScheduledTaskInfo -TaskName ClaudeBridge"
            Say ("         Logs: " + (Join-Path $StateDir "daemon.log"))
            Say "         If bind is TAILSCALE and Tailscale is down, the daemon fell"
            Say "         back to 127.0.0.1 and this address will never answer."
            return $false
        }
    }
}

# Test-Peer <name> <url> <key> <peer-root> -- steps (b) and (c)
function Test-Peer {
    param([string]$PeerName, [string]$PeerUrl, [string]$PeerKey, [string]$PeerRoot)

    $r = Invoke-Bridge -Url ($PeerUrl + "/health") -BridgeKey $PeerKey
    switch ($r.Code) {
        200 {
            $remoteMachine = Json-Field $r.Body "machine"
            if (-not $remoteMachine) { $remoteMachine = "unknown" }
            Say ("  [ok]   peer reachable       " + $PeerName + " at " + $PeerUrl + " (hostname: " + $remoteMachine + ")")
            break
        }
        401 {
            Say ("  [FAIL] peer reachable       " + $PeerName + " answered but rejected the key (401)")
            Say "         The two machines do not share the same key. Re-run setup on"
            Say "         THIS machine with the peer's key:"
            Say "           .\setup.ps1 -Key <key from the other machine>"
            Say "         or delete $Config on one machine and pair again."
            return $false
        }
        0 {
            Say ("  [FAIL] peer reachable       nothing answered at " + $PeerUrl)
            Say ("         Either the daemon on " + $PeerName + " is down, or the two machines are")
            Say "         not on the same private network."
            $hostOnly = ($PeerUrl -replace '^https?://', '') -replace ':.*$', ''
            Say "         From here, check the network:"
            Say ("           ping -n 1 " + $hostOnly)
            Say "           tailscale status"
            Say ("         On " + $PeerName + ", check the daemon is up (re-running setup there")
            Say "         re-installs it) and read ~/.claude-bridge/daemon.log."
            return $false
        }
        default {
            Say ("  [FAIL] peer reachable       " + $PeerUrl + " answered HTTP " + $r.Code + ", not 200")
            Say "         Something other than a Claude OPP daemon is listening on"
            Say "         that address and port. Confirm the URL in the pairing blob."
            return $false
        }
    }

    # ---- step (c): a real turn on the peer ----
    if (-not $PeerRoot) {
        Say "  [warn] real turn on peer     skipped"
        Say "         The pairing blob did not say which directory the peer allows"
        Say "         turns in, so there is nothing safe to run against. Verify by"
        Say "         hand once, from this machine:"
        Say ("           node bridge\client.js run " + $PeerName + " --repo <dir on " + $PeerName + "> `"say OK`"")
        return $true
    }

    $reqObj = [ordered]@{
        repo      = $PeerRoot
        prompt    = "Reply with exactly: OPP_OK"
        label     = "opp-setup-verify"
        session   = "new"
        wait      = $true
        timeoutMs = ($VerifyTurnTimeout * 1000)
    }
    $req = ($reqObj | ConvertTo-Json -Depth 4 -Compress)

    $run = Invoke-Bridge -Url ($PeerUrl + "/run") -BridgeKey $PeerKey -Method "POST" `
        -Body $req -TimeoutSec ($VerifyTurnTimeout + 20)

    $status = Json-Field $run.Body "status"
    $text = Json-Field $run.Body "text"

    if ($run.Code -eq 200 -and $text -and $text.Contains("OPP_OK")) {
        Say ("  [ok]   real turn on peer    Verified: " + $PeerName + " ran a real turn.")
        return $true
    }

    switch ($run.Code) {
        401 {
            Say ("  [FAIL] real turn on peer    " + $PeerName + " rejected the key (401)")
            Say "         /health passed a moment ago, so the daemon restarted with a"
            Say ("         different key. Re-run setup on " + $PeerName + " and pair again.")
        }
        400 {
            Say ("  [FAIL] real turn on peer    " + $PeerName + " refused the request (400)")
            Say ("         It said: " + (Json-Field $run.Body "error"))
            Say ("         The directory " + $PeerRoot + " is probably outside the allowedRoots")
            Say ("         configured on " + $PeerName + ". Check ~/.claude-bridge/config.json there.")
        }
        202 {
            Say ("  [FAIL] real turn on peer    " + $PeerName + " accepted the turn but it did not")
            $st = $status; if (-not $st) { $st = "running" }
            Say ("         finish within " + $VerifyTurnTimeout + "s (status: " + $st + ").")
            Say "         The daemon is healthy, so the likely cause is that Claude Code"
            Say ("         is NOT LOGGED IN on " + $PeerName + " -- a turn there hangs instead of")
            Say "         answering."
            Say ("         On " + $PeerName + " run:  claude    then  /login")
            Say "         then re-run this command."
        }
        0 {
            Say ("  [FAIL] real turn on peer    no response from " + $PeerName + " within " + $VerifyTurnTimeout + "s")
            Say "         The daemon answered /health, so it is up. The likely cause is"
            Say ("         that Claude Code is NOT LOGGED IN on " + $PeerName + ", so the turn never")
            Say "         completes."
            Say ("         On " + $PeerName + " run:  claude    then  /login    and re-run this.")
            Say "         Also check the log there: ~/.claude-bridge/daemon.log"
        }
        default {
            $st = $status; if (-not $st) { $st = "unknown" }
            Say ("  [FAIL] real turn on peer    HTTP " + $run.Code + " from " + $PeerName + ", status " + $st)
            $body = [string]$run.Body
            if ($body.Length -gt 300) { $body = $body.Substring(0, 300) }
            Say ("         Response: " + $body)
            Say ("         Check ~/.claude-bridge/daemon.log on " + $PeerName + ".")
        }
    }
    return $false
}

# --------------------------------------------------------------- blob print --
function Print-BlobBlock {
    param([string]$Flag, [string]$BlobOut, [string]$Headline, [string]$Closing)
    Say ""
    Hr
    Say $Headline
    Hr
    Say ""
    Say ("    .\setup.ps1 " + $Flag + " " + $BlobOut)
    Say ""
    Say "(On a macOS or Linux machine the same blob is used as:"
    if ($Flag -eq "-Join") {
        Say ("    ./setup.sh --join " + $BlobOut)
    } else {
        Say ("    ./setup.sh --peer " + $BlobOut)
    }
    Say ")"
    Say ""
    Hr
    Say "That line contains your shared key. Send it over a channel you trust"
    Say "(a password manager, an encrypted message) -- never paste it in a public"
    Say "issue, chat room or commit. Anyone holding it can run code on your machines."
    Say $Closing
    Hr
}

# ================================================================== modes =====
switch ($Mode) {

    # -------------------------------------------------------- machine 1 --------
    "setup" {
        Say "Claude OPP setup -- machine 1 of 2"
        Say ""
        Preflight

        Run-Installer -ExtraArgs @("-Key", (Resolve-InstallKey))

        Require-LocalConfig
        $MachineName = $Name
        if (-not $MachineName) { $MachineName = Get-ShortHostname }
        $BlobOut = Blob-Encode $script:LocalKey $script:LocalUrl $MachineName $script:LocalRoot

        Say ""
        Say "Verifying this machine"
        if (-not (Test-LocalDaemon)) {
            Say ""
            Say "The daemon on this machine is not answering yet, so pairing would fail."
            Say "Fix the above first, then re-run .\setup.ps1 (it is safe to re-run)."
            Remove-SetupTemp
            exit 1
        }

        if (-not $script:PrivateIp) {
            Say ""
            Say "WARNING: this machine has no private-network IP, so the line below"
            Say "points at 127.0.0.1 and your other machine cannot reach it. Install"
            Say "Tailscale, run 'tailscale up', and re-run .\setup.ps1 to get a usable line."
        }

        Print-BlobBlock "-Join" $BlobOut `
            ("DONE on this machine (`"" + $MachineName + "`", " + $script:LocalUrl + "). Now run this ONE line on your other machine, inside a clone of this repo:") `
            "That machine will install itself, pair with this one, run a real test turn, and print one last line to paste back here."
        break
    }

    # -------------------------------------------------------- machine 2 --------
    "join" {
        Say "Claude OPP setup -- joining an existing machine"
        Say ""

        $D = Blob-Decode $Blob
        $PeerKey = $D.K
        $PeerUrl = $D.U
        $PeerName = $D.N
        $PeerRoot = $D.R
        Say ("Pairing with `"" + $PeerName + "`" at " + $PeerUrl)
        Say ""

        Preflight
        Run-Installer -ExtraArgs @("-Key", $PeerKey)
        Require-LocalConfig

        if ($script:LocalKey -ne $PeerKey) {
            Say ""
            SayErr "ERROR: this machine already had $Config with a different shared key,"
            SayErr "so the installer kept the old one and the two machines cannot talk."
            SayErr "  Either re-run setup on the OTHER machine with this machine's key,"
            SayErr "  or stop the daemon here, delete $Config, and re-run this same"
            SayErr "  -Join command to adopt the peer's key."
            Remove-SetupTemp
            exit 1
        }

        Say ""
        Say "Recording the peer in $ClientConfig"
        if (-not (Merge-ClientConfig $PeerName $PeerUrl $PeerKey)) { Remove-SetupTemp; exit 1 }

        Say ""
        Say "Verifying"
        $VerifyOk = $true
        if (-not (Test-LocalDaemon)) { $VerifyOk = $false }
        if (-not (Test-Peer $PeerName $PeerUrl $PeerKey $PeerRoot)) { $VerifyOk = $false }

        $MachineName = $Name
        if (-not $MachineName) { $MachineName = Get-ShortHostname }
        $BlobOut = Blob-Encode $script:LocalKey $script:LocalUrl $MachineName $script:LocalRoot

        if (-not $VerifyOk) {
            Say ""
            Hr
            Say "Pairing is INCOMPLETE. This machine is installed and $ClientConfig"
            Say ("now lists `"" + $PeerName + "`", but a check above failed -- read it, fix it,")
            Say "then re-run:"
            Say ("    .\setup.ps1 -Peer " + $BlobOut)
            Say "on THIS machine to re-verify without reinstalling anything."
            Hr
            Remove-SetupTemp
            exit 1
        }

        Print-BlobBlock "-Peer" $BlobOut `
            ("DONE on this machine (`"" + $MachineName + "`", " + $script:LocalUrl + "), and `"" + $PeerName + "`" ran a real turn for us. Run this LAST line back on `"" + $PeerName + "`":") `
            "It only records this machine there and verifies both directions -- it installs nothing."
        break
    }

    # ------------------------------------------------- finish on machine 1 -----
    "peer" {
        Say "Claude OPP setup -- recording a peer (no install)"
        Say ""

        $D = Blob-Decode $Blob
        $PeerKey = $D.K
        $PeerUrl = $D.U
        $PeerName = $D.N
        $PeerRoot = $D.R

        Preflight
        Require-LocalConfig

        if ($script:LocalKey -ne $PeerKey) {
            SayErr "ERROR: the key in this blob is not the key this machine's daemon uses."
            SayErr ("  This machine's key ends with: ..." + (Tail6 $script:LocalKey))
            SayErr ("  The blob's key ends with:     ..." + (Tail6 $PeerKey))
            SayErr "  You are probably pasting a blob from a machine that was set up"
            SayErr "  independently instead of with '.\setup.ps1 -Join <blob from here>'."
            SayErr ("  Re-run setup on that machine with:  .\setup.ps1 -Key " + $script:LocalKey)
            Remove-SetupTemp
            exit 1
        }

        Say "Recording the peer in $ClientConfig"
        if (-not (Merge-ClientConfig $PeerName $PeerUrl $PeerKey)) { Remove-SetupTemp; exit 1 }

        Say ""
        Say "Verifying"
        $VerifyOk = $true
        if (-not (Test-LocalDaemon)) { $VerifyOk = $false }
        if (-not (Test-Peer $PeerName $PeerUrl $PeerKey $PeerRoot)) { $VerifyOk = $false }

        Say ""
        Hr
        if ($VerifyOk) {
            Say "Bridge complete, verified in both directions."
            Say ""
            Say ("  This machine : " + $script:LocalUrl)
            Say ("  Peer         : " + $PeerName + " at " + $PeerUrl)
            Say ("  Peers file   : " + $ClientConfig)
            Say ""
            Say "Try it:"
            Say ("    node bridge\client.js health " + $PeerName)
            Say ("    node bridge\client.js run " + $PeerName + " --repo <dir on " + $PeerName + "> `"say hi`"")
            Hr
        } else {
            Say "A check above failed, so the bridge is not verified in this direction."
            Say "Fix what it named, then re-run the same .\setup.ps1 -Peer <blob> line."
            Say "Nothing needs reinstalling."
            Hr
            Remove-SetupTemp
            exit 1
        }
        break
    }
}

Remove-SetupTemp
exit 0
