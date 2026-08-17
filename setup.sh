#!/usr/bin/env bash
# Claude OPP setup -- the single command you run on each machine.
#
#   ./setup.sh                    set up THIS machine (machine 1), then print one
#                                 line to run on the other machine
#   ./setup.sh --join <blob>      set up this machine and pair it with the machine
#                                 that printed <blob>
#   ./setup.sh --peer <blob>      finish pairing back on machine 1 (no install)
#   ./setup.sh --root <dir>       directory remote turns are allowed to touch
#                                 (default: $HOME/projects)
#   ./setup.sh --key <hex>        use an existing shared key instead of a new one
#   ./setup.sh --name <name>      name other machines will use for this one
#                                 (default: this machine's short hostname)
#   ./setup.sh --uninstall        remove the service from this machine
#   ./setup.sh --help             this text
#
# On Windows use setup.ps1 instead.
#
# SECURITY: the daemon this installs runs Claude Code turns with permission
# prompts disabled. Anyone holding the shared key can execute code as you. Keep
# the key secret and keep the daemon on a private network (Tailscale or similar).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE_DIR="$HOME/.claude-bridge"
CONFIG="$STATE_DIR/config.json"
CLIENT_CONFIG="$STATE_DIR/client.json"
CLAUDE_PROBE_TIMEOUT=120
VERIFY_TURN_TIMEOUT=180

MODE="setup"
BLOB=""
OPT_ROOT=""
OPT_KEY=""
OPT_NAME=""

TMPDIR_SETUP=""
cleanup() { [ -n "$TMPDIR_SETUP" ] && rm -rf "$TMPDIR_SETUP"; return 0; }
trap cleanup EXIT

say() { printf '%s\n' "$*"; }
hr() { say "------------------------------------------------------------"; }

usage() {
  # Print the comment block at the top of this file, minus the shebang.
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"
}

# ---------------------------------------------------------------- arguments --
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --join)
      MODE="join"
      BLOB="${2:-}"
      if [ -z "$BLOB" ]; then
        say "ERROR: --join needs the blob that machine 1 printed." >&2
        say "  It looks like:  ./setup.sh --join eyJrIjoi...." >&2
        exit 1
      fi
      shift 2 ;;
    --peer)
      MODE="peer"
      BLOB="${2:-}"
      if [ -z "$BLOB" ]; then
        say "ERROR: --peer needs the blob that machine 2 printed." >&2
        say "  It looks like:  ./setup.sh --peer eyJrIjoi...." >&2
        exit 1
      fi
      shift 2 ;;
    --root)
      OPT_ROOT="${2:-}"
      [ -n "$OPT_ROOT" ] || { say "ERROR: --root needs a directory, e.g. --root \"\$HOME/code\"" >&2; exit 1; }
      shift 2 ;;
    --key)
      OPT_KEY="${2:-}"
      [ -n "$OPT_KEY" ] || { say "ERROR: --key needs a value (the shared key from your other machine)" >&2; exit 1; }
      shift 2 ;;
    --name)
      OPT_NAME="${2:-}"
      [ -n "$OPT_NAME" ] || { say "ERROR: --name needs a value, e.g. --name laptop" >&2; exit 1; }
      shift 2 ;;
    --uninstall) MODE="uninstall"; shift ;;
    *)
      say "ERROR: unknown argument: $1" >&2
      say "Run './setup.sh --help' to see every option." >&2
      exit 1 ;;
  esac
done

# ------------------------------------------------------------------ helpers --
# Scratch space for probe output and HTTP bodies. Created once, here, because a
# command substitution runs in a subshell and could not set this variable.
TMPDIR_SETUP="$(mktemp -d "${TMPDIR:-/tmp}/claude-bridge-setup.XXXXXX")"
mktmp() { printf '%s' "$TMPDIR_SETUP"; }

# run_with_timeout <seconds> <command...>
# Returns the command's exit code, or 124 if it had to be killed. Written by
# hand because macOS ships no coreutils `timeout`.
run_with_timeout() {
  local secs="$1"; shift
  local waited=0 rc=0
  "$@" &
  local pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$waited" -ge "$secs" ]; then
      kill -9 "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      return 124
    fi
    sleep 1
    waited=$((waited + 1))
  done
  wait "$pid" || rc=$?
  return "$rc"
}

# http_code <url> <key> <outfile> [curl args...] -- echoes the HTTP status,
# or 000 when nothing answered at all.
http_code() {
  local url="$1" key="$2" out="$3"; shift 3
  local code
  code="$(curl -s -o "$out" -w '%{http_code}' -m 15 -H "x-bridge-key: $key" "$@" "$url" 2>/dev/null || true)"
  [ -n "$code" ] || code="000"
  printf '%s' "$code"
}

short_hostname() {
  local h
  h="$(hostname -s 2>/dev/null || hostname 2>/dev/null || echo machine)"
  # client.json keys are typed by humans on the command line; keep them tame.
  printf '%s' "$h" | tr 'A-Z' 'a-z' | tr -c 'a-z0-9._-' '-' | sed -e 's/-*$//' -e 's/^-*//'
}

tailscale_bin() {
  if command -v tailscale >/dev/null 2>&1; then
    command -v tailscale
    return 0
  fi
  # macOS App Store / standalone app: the CLI is inside the bundle.
  if [ -x "/Applications/Tailscale.app/Contents/MacOS/Tailscale" ]; then
    printf '%s' "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
    return 0
  fi
  return 1
}

private_ip() {
  local ts
  ts="$(tailscale_bin 2>/dev/null || true)"
  [ -n "$ts" ] || return 1
  "$ts" ip -4 2>/dev/null | head -n1
}

# cfg_field <file> <key> -- prints "" if absent. Fails if the file is unreadable.
cfg_field() {
  node -e '
    const fs = require("fs");
    let c;
    try { c = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); }
    catch (e) { console.error(e.message); process.exit(1); }
    const v = c[process.argv[2]];
    if (v === undefined || v === null) { console.log(""); }
    else if (Array.isArray(v)) { console.log(v.length ? String(v[0]) : ""); }
    else { console.log(String(v)); }
  ' "$1" "$2"
}

# json_field <file> <key> -- same, for small response bodies.
json_field() {
  node -e '
    const fs = require("fs");
    let c;
    try { c = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch (e) { process.exit(0); }
    const v = c[process.argv[2]];
    console.log(v === undefined || v === null ? "" : String(v));
  ' "$1" "$2" 2>/dev/null || true
}

blob_encode() {
  # blob_encode <key> <url> <name> [allowedRoot]
  node -e '
    const o = { k: process.argv[1], u: process.argv[2], n: process.argv[3] };
    if (process.argv[4]) o.r = process.argv[4];
    process.stdout.write(Buffer.from(JSON.stringify(o), "utf8").toString("base64"));
  ' "$1" "$2" "$3" "${4:-}"
}

# blob_decode <blob> -- prints key, url, name, root on four lines, or explains
# on stderr and exits 1.
blob_decode() {
  node -e '
    const raw = String(process.argv[1] || "").trim();
    const json = Buffer.from(raw, "base64").toString("utf8");
    let o;
    try { o = JSON.parse(json); } catch (e) {
      console.error("The pairing blob is not valid. It did not decode to JSON.");
      // Keep the preview printable: a bad paste decodes to arbitrary bytes.
      console.error("It decoded to: " + JSON.stringify(json.slice(0, 80).replace(/[^\x20-\x7E]/g, ".")));
      console.error("Copy the WHOLE single line the other machine printed, with no");
      console.error("line breaks and nothing else around it.");
      process.exit(1);
    }
    const missing = ["k", "u", "n"].filter(function (f) { return typeof o[f] !== "string" || !o[f]; });
    if (missing.length) {
      console.error("The pairing blob decoded but is missing: " + missing.join(", "));
      console.error("It must carry the shared key (k), the peer URL (u) and the peer name (n).");
      console.error("Re-run setup on the other machine and copy its line again.");
      process.exit(1);
    }
    if (!/^https?:\/\//.test(o.u)) {
      console.error("The pairing blob has a URL that is not http(s): " + o.u);
      process.exit(1);
    }
    process.stdout.write([o.k, o.u, o.n, o.r || ""].join("\n") + "\n");
  ' "$1"
}

# --------------------------------------------------------------- uninstall ---
if [ "$MODE" = "uninstall" ]; then
  case "$(uname -s)" in
    Darwin) exec bash "$SCRIPT_DIR/deploy/install-macos.sh" --uninstall ;;
    Linux)  exec bash "$SCRIPT_DIR/deploy/install-linux.sh" --uninstall ;;
    *)      say "ERROR: --uninstall on this platform is not handled by setup.sh." >&2
            say "  Windows: powershell -ExecutionPolicy Bypass -File deploy\\install-windows.ps1 -Uninstall" >&2
            exit 1 ;;
  esac
fi

# ---------------------------------------------------------------- preflight --
# Every check runs before anything is written, and every failure is reported in
# one pass with the exact command that fixes it.
FAIL_COUNT=0
FAIL_TEXT=""
WARN_TEXT=""

add_fail() { FAIL_COUNT=$((FAIL_COUNT + 1)); FAIL_TEXT="$FAIL_TEXT$1
"; }
add_warn() { WARN_TEXT="$WARN_TEXT$1
"; }

PLATFORM=""
PRIVATE_IP=""

# ------------------------------------------------------------ install hints --
# A failed check prints the actual commands for THIS machine, not a bare URL.
# On Linux which commands are right depends on the package manager present, so
# look before printing. These are only ever called from preflight, after
# PLATFORM has been set.

# pkg_manager -- prints brew, apt, dnf or none.
pkg_manager() {
  if command -v brew >/dev/null 2>&1; then printf '%s' "brew"; return 0; fi
  if command -v apt-get >/dev/null 2>&1; then printf '%s' "apt"; return 0; fi
  if command -v dnf >/dev/null 2>&1; then printf '%s' "dnf"; return 0; fi
  printf '%s' "none"
}

doc_pointer() {
  printf '%s\n' \
    "  Every step, with the command that proves it worked: docs/PREREQUISITES.md" \
    "  or let Claude Code do it for you: see SETUP-WITH-CLAUDE.md"
}

hint_node() {
  local pm
  pm="$(pkg_manager)"
  if [ "$PLATFORM" = "macos" ]; then
    if [ "$pm" = "brew" ]; then
      printf '%s\n' \
        "  Install it:  brew install node" \
        "  or with nvm: nvm install 20"
    else
      printf '%s\n' \
        "  Homebrew is the easy path. Install it from https://brew.sh, then:" \
        "      brew install node" \
        "  or download the macOS installer (LTS) from https://nodejs.org"
    fi
    return 0
  fi
  case "$pm" in
    brew)
      printf '%s\n' \
        "  Install it:  brew install node" ;;
    apt)
      printf '%s\n' \
        "  Debian/Ubuntu:" \
        "      sudo apt-get update && sudo apt-get install -y nodejs npm" \
        "  Then check 'node -v': the version apt ships is frequently older than" \
        "  18. If it is, use nvm instead, which needs no root:" \
        "      curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash" \
        "      nvm install 20" \
        "  That last command pipes a downloaded script into a shell as you. To" \
        "  read it first: curl -fsSL <that url> -o nvm-install.sh, read it, then" \
        "  bash ./nvm-install.sh" ;;
    dnf)
      printf '%s\n' \
        "  Fedora/RHEL:" \
        "      sudo dnf install -y nodejs" \
        "  Then check 'node -v'. If it is older than 18:" \
        "      sudo dnf module install nodejs:20" ;;
    *)
      printf '%s\n' \
        "  No apt, dnf or brew was found here, so use your distribution's own" \
        "  package manager, or nvm, which needs no root:" \
        "      curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash" \
        "      nvm install 20" \
        "  That pipes a downloaded script into a shell as you. To read it first:" \
        "  curl -fsSL <that url> -o nvm-install.sh, read it, then bash ./nvm-install.sh" ;;
  esac
}

hint_claude() {
  printf '%s\n' \
    "  Install it:  npm install -g @anthropic-ai/claude-code" \
    "  Then sign in. This part needs a human -- no script and no agent can do" \
    "  it for you:" \
    "      claude" \
    "      /login          (a browser opens; finish the sign-in there)" \
    "  Prove it works:  claude -p \"say OK\"" \
    "  ('claude auth status' can report a stale \"logged in\" -- do not trust it.)"
}

hint_tailscale() {
  local pm
  pm="$(pkg_manager)"
  if [ "$PLATFORM" = "macos" ]; then
    if [ "$pm" = "brew" ]; then
      printf '%s\n' \
        "      brew install --cask tailscale" \
        "  then launch Tailscale.app once and sign in (a browser opens; a human" \
        "  must finish it). The Mac App Store build works too. Its CLI lives at" \
        "  /Applications/Tailscale.app/Contents/MacOS/Tailscale"
    else
      printf '%s\n' \
        "  Download it from https://tailscale.com/download/macos (or the Mac App" \
        "  Store), launch it once and sign in (a browser opens; a human must" \
        "  finish it). Its CLI lives at" \
        "  /Applications/Tailscale.app/Contents/MacOS/Tailscale"
    fi
    return 0
  fi
  printf '%s\n' \
    "      curl -fsSL https://tailscale.com/install.sh | sh" \
    "      sudo tailscale up" \
    "  The first line is Tailscale's own documented installer, but be clear on" \
    "  what it does: it downloads a script and runs it as root. If you would" \
    "  rather see it first:" \
    "      curl -fsSL https://tailscale.com/install.sh -o tailscale-install.sh" \
    "      less tailscale-install.sh && sudo sh ./tailscale-install.sh" \
    "  'tailscale up' opens a browser to authenticate; a human must finish it."
}

preflight() {
  say "Preflight"

  # --- platform ---
  case "$(uname -s)" in
    Darwin) PLATFORM="macos"; say "  [ok]   platform             macOS" ;;
    Linux)  PLATFORM="linux"; say "  [ok]   platform             Linux" ;;
    *)
      say "  [FAIL] platform             $(uname -s)"
      add_fail "platform: setup.sh handles macOS and Linux only (this is $(uname -s)).
  On Windows run instead, from a PowerShell window in this folder:
      powershell -ExecutionPolicy Bypass -File .\\setup.ps1
  On anything else, run the daemon yourself: node bridge/daemon.js" ;;
  esac

  # --- node ---
  local node_bin node_ver node_major
  node_bin="$(command -v node || true)"
  if [ -z "$node_bin" ]; then
    say "  [FAIL] node                 not found on PATH"
    add_fail "node: 'node' is not on your PATH.
  The bridge needs Node.js 18 or newer.
$(hint_node)
  Then open a NEW terminal so PATH is refreshed and re-run ./setup.sh
$(doc_pointer)"
  else
    node_ver="$(node -v 2>/dev/null || echo "")"
    node_major="$(printf '%s' "$node_ver" | sed -e 's/^v//' -e 's/\..*$//')"
    case "$node_major" in
      ''|*[!0-9]*)
        say "  [FAIL] node                 could not read a version from 'node -v'"
        add_fail "node: 'node -v' printed \"$node_ver\", which is not a version.
  Check that 'node' really is Node.js: command -v node && node -v" ;;
      *)
        if [ "$node_major" -lt 18 ]; then
          say "  [FAIL] node                 $node_ver (need 18 or newer)"
          add_fail "node: found $node_ver, but the bridge needs Node 18 or newer.
$(hint_node)
  Then re-run ./setup.sh from a shell where 'node -v' shows the new version.
$(doc_pointer)"
        else
          say "  [ok]   node                 $node_ver at $node_bin"
        fi ;;
    esac
  fi

  # --- curl ---
  if command -v curl >/dev/null 2>&1; then
    say "  [ok]   curl                 $(command -v curl)"
  else
    say "  [FAIL] curl                 not found on PATH"
    add_fail "curl: setup.sh uses curl to verify the daemons over the network.
  Install it (Debian/Ubuntu: sudo apt install curl, Fedora: sudo dnf install curl)
  and re-run ./setup.sh"
  fi

  # --- claude on PATH ---
  local claude_bin
  claude_bin="$(command -v claude || true)"
  if [ -z "$claude_bin" ]; then
    say "  [FAIL] claude CLI            not found on PATH"
    add_fail "claude: the Claude Code CLI is not on your PATH.
$(hint_claude)
  Then re-run ./setup.sh
  (If you installed it with nvm, use the same shell that has nvm loaded.)
$(doc_pointer)"
  else
    say "  [ok]   claude CLI           $claude_bin"

    # --- claude ACTUALLY works ---
    # This is the whole point of the preflight. 'claude auth status' has been
    # observed reporting a stale "logged in" against credentials that fail on
    # every real turn, so the only trustworthy check is running a turn.
    local probe_out rc
    probe_out="$(mktmp)/claude-probe.txt"
    claude_probe() { claude -p "say OK" >"$probe_out" 2>&1; }
    rc=0
    run_with_timeout "$CLAUDE_PROBE_TIMEOUT" claude_probe || rc=$?
    if [ "$rc" = "0" ] && [ -s "$probe_out" ]; then
      say "  [ok]   claude turn          runs (this machine is logged in)"
    elif [ "$rc" = "124" ]; then
      say "  [FAIL] claude turn          no answer in ${CLAUDE_PROBE_TIMEOUT}s"
      add_fail "claude: 'claude -p \"say OK\"' did not finish in ${CLAUDE_PROBE_TIMEOUT} seconds.
  Run it yourself and watch what happens:
      claude -p \"say OK\"
  A first run can sit waiting for a login prompt or a proxy. Fix whatever it is
  waiting on, then re-run ./setup.sh"
    else
      say "  [FAIL] claude turn          failed (exit $rc)"
      add_fail "claude: Claude Code is installed but could not complete a turn on this
  machine. The usual cause is that nobody is logged in here, or the saved
  login expired.
  Run:  claude
  then: /login          (a browser opens; a human must finish it)
  Then re-run this script.
  Note: 'claude auth status' can report a stale \"logged in\" and cannot be
  trusted -- only a real turn proves it, which is what this check does.
  What the probe printed:
$(sed -e 's/^/      /' "$probe_out" 2>/dev/null | head -n 8)"
    fi
  fi

  # --- private network IP ---
  PRIVATE_IP="$(private_ip 2>/dev/null || true)"
  if [ -n "$PRIVATE_IP" ]; then
    say "  [ok]   private network IP   $PRIVATE_IP (tailscale)"
  else
    say "  [warn] private network IP   none found"
    add_warn "No private-network IPv4 address was found on this machine.
  What the bridge actually needs is one IP address your OTHER machine can
  reach over a private network. Without one the daemon falls back to binding
  127.0.0.1, the other machine cannot reach it, and pairing fails at the
  network step.
  Tailscale is the easy path, and it is what this script looks for -- but it
  is not the only one. Any private address both machines can reach works:
  WireGuard, ZeroTier, another VPN, or a plain LAN.
  Easiest fix -- install Tailscale on BOTH machines and sign both into the
  same account:
$(hint_tailscale)
  Then confirm 'tailscale ip -4' prints an address on each machine, and
  re-run ./setup.sh
  Already on some other private network? Skip Tailscale. In
      $CONFIG
  set \"bind\" to this machine's private IP on that network, for example
      \"bind\": \"192.168.1.42\"
  and restart the daemon. The other machine must be able to reach it.
  Never work around this by binding 0.0.0.0: this daemon runs code on demand.
$(doc_pointer)"
  fi

  say ""
  if [ -n "$WARN_TEXT" ]; then
    say "Warnings"
    printf '%s' "$WARN_TEXT" | sed -e 's/^/  /'
    say ""
  fi
  if [ "$FAIL_COUNT" -gt 0 ]; then
    hr
    say "Setup stopped: $FAIL_COUNT check(s) failed. Nothing was installed or changed."
    hr
    printf '%s' "$FAIL_TEXT" | sed -e 's/^/  /'
    hr
    say "Fix the above and run the same command again. It is safe to re-run."
    exit 1
  fi
}

# --------------------------------------------------------------- installer ---
run_installer() {
  # run_installer [extra installer args...]
  local installer
  case "$PLATFORM" in
    macos) installer="$SCRIPT_DIR/deploy/install-macos.sh" ;;
    linux) installer="$SCRIPT_DIR/deploy/install-linux.sh" ;;
    *) say "ERROR: no installer for platform '$PLATFORM'" >&2; exit 1 ;;
  esac
  if [ ! -f "$installer" ]; then
    say "ERROR: installer not found at $installer" >&2
    say "  setup.sh must be run from inside a full clone of the repository:" >&2
    say "    git clone <repo-url> && cd <repo> && ./setup.sh" >&2
    exit 1
  fi

  if [ -n "$OPT_ROOT" ]; then
    set -- "$@" --root "$OPT_ROOT"
  fi
  local args="$*"

  say ""
  hr
  say "Installing the daemon (deploy/$(basename "$installer") $args)"
  hr
  if ! bash "$installer" "$@"; then
    say "" >&2
    say "ERROR: the installer failed. Read its output above -- it names the exact" >&2
    say "problem (missing --root, an existing config it refused to overwrite, or a" >&2
    say "service that would not start). Fix that and re-run this script." >&2
    exit 1
  fi
}

# ------------------------------------------------------------- local config --
require_local_config() {
  if [ ! -f "$CONFIG" ]; then
    say "ERROR: no daemon config at $CONFIG" >&2
    say "  This machine has not been set up yet. Run './setup.sh' here first," >&2
    say "  then come back and re-run this command." >&2
    exit 1
  fi
  LOCAL_KEY="$(cfg_field "$CONFIG" key)" || {
    say "ERROR: $CONFIG could not be parsed as JSON (message above)." >&2
    say "  Fix the file by hand, or delete it and re-run './setup.sh'." >&2
    exit 1
  }
  LOCAL_PORT="$(cfg_field "$CONFIG" port)"
  [ -n "$LOCAL_PORT" ] || LOCAL_PORT=4747
  LOCAL_ROOT="$(cfg_field "$CONFIG" allowedRoots)"
  if [ -z "$LOCAL_KEY" ]; then
    say "ERROR: $CONFIG has no \"key\"." >&2
    say "  Add one and restart the daemon, or delete the file and re-run ./setup.sh" >&2
    exit 1
  fi
  # Honour an explicit "bind" in config.json. Someone on WireGuard, a LAN, or
  # any non-Tailscale network is told (by this script's own Tailscale warning)
  # to pin "bind" to their private IP -- probing the Tailscale address here
  # would then report a failure against a daemon that is perfectly healthy.
  LOCAL_BIND="$(cfg_field "$CONFIG" bind)"
  case "$LOCAL_BIND" in
    ""|TAILSCALE)
      if [ -n "$PRIVATE_IP" ]; then
        LOCAL_HOST="$PRIVATE_IP"
      else
        LOCAL_HOST="127.0.0.1"
      fi
      ;;
    0.0.0.0)
      # The daemon refuses this, but never advertise it as a reachable address.
      LOCAL_HOST="127.0.0.1"
      ;;
    *)
      LOCAL_HOST="$LOCAL_BIND"
      ;;
  esac
  LOCAL_URL="http://$LOCAL_HOST:$LOCAL_PORT"
}

# ------------------------------------------------------------ client.json ----
merge_client_config() {
  # merge_client_config <name> <url> <key>
  node -e '
    const fs = require("fs");
    const path = require("path");
    const [file, name, url, key] = process.argv.slice(1);
    let cfg = { key: key, machines: {} };
    if (fs.existsSync(file)) {
      let raw = fs.readFileSync(file, "utf8");
      try { cfg = JSON.parse(raw); } catch (e) {
        console.error("ERROR: " + file + " exists but is not valid JSON: " + e.message);
        console.error("  Fix or delete that file, then re-run this command.");
        process.exit(1);
      }
      if (!cfg.machines || typeof cfg.machines !== "object") cfg.machines = {};
      if (cfg.key && cfg.key !== key) {
        console.error("ERROR: " + file + " already holds a DIFFERENT shared key.");
        console.error("  Every machine in one bridge must share exactly one key.");
        console.error("  Existing key ends with: ..." + String(cfg.key).slice(-6));
        console.error("  New key ends with:      ..." + String(key).slice(-6));
        console.error("  Either re-run setup on the other machine using the existing key");
        console.error("  (./setup.sh --key <existing key>), or delete " + file);
        console.error("  and re-pair every machine.");
        process.exit(1);
      }
      cfg.key = key;
    }
    const prev = cfg.machines[name];
    cfg.machines[name] = url;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch (e) {}
    if (prev && prev !== url) {
      console.log("Updated peer \"" + name + "\": " + prev + " -> " + url);
    } else if (prev) {
      console.log("Peer \"" + name + "\" already pointed at " + url + " (unchanged).");
    } else {
      console.log("Added peer \"" + name + "\" -> " + url);
    }
  ' "$CLIENT_CONFIG" "$1" "$2" "$3"
}

# ----------------------------------------------------------- verification ----
# verify_local -- step (a)
verify_local() {
  local out code
  out="$(mktmp)/local-health.json"
  code="$(http_code "$LOCAL_URL/health" "$LOCAL_KEY" "$out")"
  case "$code" in
    200)
      say "  [ok]   local daemon         $LOCAL_URL answered /health"
      return 0 ;;
    401)
      say "  [FAIL] local daemon         $LOCAL_URL rejected our own key (401)"
      say "         Something else is listening on that port, or $CONFIG was"
      say "         edited after the daemon started."
      say "         Fix: re-run ./setup.sh, then check the daemon log:"
      say "           $STATE_DIR/daemon.log"
      return 1 ;;
    *)
      say "  [FAIL] local daemon         nothing answered at $LOCAL_URL (code $code)"
      if [ "$PLATFORM" = "macos" ]; then
        say "         Fix: launchctl print gui/\$(id -u)/com.claude-bridge | head -n 20"
      else
        say "         Fix: systemctl --user status claude-bridge"
      fi
      say "         Logs: $STATE_DIR/daemon.log"
      say "         If bind is TAILSCALE and Tailscale is down, the daemon fell"
      say "         back to 127.0.0.1 and this address will never answer."
      return 1 ;;
  esac
}

# verify_peer <name> <url> <key> <peer-root> -- steps (b) and (c)
verify_peer() {
  local name="$1" url="$2" key="$3" peer_root="$4"
  local out code
  out="$(mktmp)/peer-health.json"

  code="$(http_code "$url/health" "$key" "$out")"
  case "$code" in
    200)
      local remote_machine
      remote_machine="$(json_field "$out" machine)"
      say "  [ok]   peer reachable       $name at $url (hostname: ${remote_machine:-unknown})"
      ;;
    401)
      say "  [FAIL] peer reachable       $name answered but rejected the key (401)"
      say "         The two machines do not share the same key. Re-run setup on"
      say "         THIS machine with the peer's key:"
      say "           ./setup.sh --key <key from the other machine>"
      say "         or delete $CONFIG on one machine and pair again."
      return 1 ;;
    000)
      say "  [FAIL] peer reachable       nothing answered at $url"
      say "         Either the daemon on $name is down, or the two machines are"
      say "         not on the same private network."
      say "         From here, check the network:"
      say "           ping -c1 $(printf '%s' "$url" | sed -e 's|^https\{0,1\}://||' -e 's|:.*$||')"
      say "           tailscale status"
      say "         On $name, check the daemon is up (re-running ./setup.sh there"
      say "         re-installs it) and read ~/.claude-bridge/daemon.log."
      return 1 ;;
    *)
      say "  [FAIL] peer reachable       $url answered HTTP $code, not 200"
      say "         Something other than a Claude OPP daemon is listening on"
      say "         that address and port. Confirm the URL in the pairing blob."
      return 1 ;;
  esac

  # ---- step (c): a real turn on the peer ----
  if [ -z "$peer_root" ]; then
    say "  [warn] real turn on peer     skipped"
    say "         The pairing blob did not say which directory the peer allows"
    say "         turns in, so there is nothing safe to run against. Verify by"
    say "         hand once, from this machine:"
    say "           node bridge/client.js run $name --repo <dir on $name> \"say OK\""
    return 0
  fi

  local req resp rc
  req="$(mktmp)/run-req.json"
  resp="$(mktmp)/run-resp.json"
  node -e '
    const fs = require("fs");
    fs.writeFileSync(process.argv[1], JSON.stringify({
      repo: process.argv[2],
      prompt: "Reply with exactly: OPP_OK",
      label: "opp-setup-verify",
      session: "new",
      wait: true,
      timeoutMs: Number(process.argv[3]) * 1000,
    }));
  ' "$req" "$peer_root" "$VERIFY_TURN_TIMEOUT"

  code="$(curl -s -o "$resp" -w '%{http_code}' -m "$((VERIFY_TURN_TIMEOUT + 20))" \
        -H "x-bridge-key: $key" -H "content-type: application/json" \
        -X POST --data-binary "@$req" "$url/run" 2>/dev/null || true)"
  [ -n "$code" ] || code="000"

  local text status
  status="$(json_field "$resp" status)"
  text="$(json_field "$resp" text)"

  if [ "$code" = "200" ] && printf '%s' "$text" | grep -q "OPP_OK"; then
    say "  [ok]   real turn on peer    Verified: $name ran a real turn."
    return 0
  fi

  case "$code" in
    401)
      say "  [FAIL] real turn on peer    $name rejected the key (401)"
      say "         /health passed a moment ago, so the daemon restarted with a"
      say "         different key. Re-run ./setup.sh on $name and pair again." ;;
    400)
      say "  [FAIL] real turn on peer    $name refused the request (400)"
      say "         It said: $(json_field "$resp" error)"
      say "         The directory $peer_root is probably outside the allowedRoots"
      say "         configured on $name. Check ~/.claude-bridge/config.json there." ;;
    202)
      say "  [FAIL] real turn on peer    $name accepted the turn but it did not"
      say "         finish within ${VERIFY_TURN_TIMEOUT}s (status: ${status:-running})."
      say "         The daemon is healthy, so the likely cause is that Claude Code"
      say "         is NOT LOGGED IN on $name -- a turn there hangs instead of"
      say "         answering."
      say "         On $name run:  claude    then  /login"
      say "         then re-run this command." ;;
    000)
      say "  [FAIL] real turn on peer    no response from $name within ${VERIFY_TURN_TIMEOUT}s"
      say "         The daemon answered /health, so it is up. The likely cause is"
      say "         that Claude Code is NOT LOGGED IN on $name, so the turn never"
      say "         completes."
      say "         On $name run:  claude    then  /login    and re-run this."
      say "         Also check the log there: ~/.claude-bridge/daemon.log" ;;
    *)
      say "  [FAIL] real turn on peer    HTTP $code from $name, status ${status:-unknown}"
      say "         Response: $(head -c 300 "$resp" 2>/dev/null)"
      say "         Check ~/.claude-bridge/daemon.log on $name." ;;
  esac
  return 1
}

# --------------------------------------------------------------- blob print --
print_blob_block() {
  # print_blob_block <flag> <blob> <headline> <closing line>
  local flag="$1" blob="$2" headline="$3" closing="$4"
  say ""
  hr
  say "$headline"
  hr
  say ""
  say "    ./setup.sh $flag $blob"
  say ""
  hr
  say "That line contains your shared key. Send it over a channel you trust"
  say "(a password manager, an encrypted message) -- never paste it in a public"
  say "issue, chat room or commit. Anyone holding it can run code on your machines."
  say "$closing"
  hr
}

# ================================================================== modes =====
case "$MODE" in

  # -------------------------------------------------------- machine 1 --------
  setup)
    say "Claude OPP setup -- machine 1 of 2"
    say ""
    preflight

    if [ -n "$OPT_KEY" ]; then
      run_installer --key "$OPT_KEY"
    else
      run_installer
    fi

    require_local_config
    NAME="${OPT_NAME:-$(short_hostname)}"
    BLOB_OUT="$(blob_encode "$LOCAL_KEY" "$LOCAL_URL" "$NAME" "$LOCAL_ROOT")"

    say ""
    say "Verifying this machine"
    verify_local || {
      say ""
      say "The daemon on this machine is not answering yet, so pairing would fail."
      say "Fix the above first, then re-run ./setup.sh (it is safe to re-run)."
      exit 1
    }

    if [ -z "$PRIVATE_IP" ]; then
      say ""
      say "WARNING: this machine has no private-network IP, so the line below"
      say "points at 127.0.0.1 and your other machine cannot reach it. Install"
      say "Tailscale, run 'tailscale up', and re-run ./setup.sh to get a usable line."
    fi

    print_blob_block "--join" "$BLOB_OUT" \
      "DONE on this machine (\"$NAME\", $LOCAL_URL). Now run this ONE line on your other machine, inside a clone of this repo:" \
      "That machine will install itself, pair with this one, run a real test turn, and print one last line to paste back here."
    ;;

  # -------------------------------------------------------- machine 2 --------
  join)
    say "Claude OPP setup -- joining an existing machine"
    say ""

    DECODED="$(blob_decode "$BLOB")" || exit 1
    PEER_KEY="$(printf '%s\n' "$DECODED" | sed -n 1p)"
    PEER_URL="$(printf '%s\n' "$DECODED" | sed -n 2p)"
    PEER_NAME="$(printf '%s\n' "$DECODED" | sed -n 3p)"
    PEER_ROOT="$(printf '%s\n' "$DECODED" | sed -n 4p)"
    say "Pairing with \"$PEER_NAME\" at $PEER_URL"
    say ""

    preflight
    run_installer --key "$PEER_KEY"
    require_local_config

    if [ "$LOCAL_KEY" != "$PEER_KEY" ]; then
      say ""
      say "ERROR: this machine already had $CONFIG with a different shared key," >&2
      say "so the installer kept the old one and the two machines cannot talk." >&2
      say "  Either re-run setup on the OTHER machine with this machine's key," >&2
      say "  or stop the daemon here, delete $CONFIG, and re-run this same" >&2
      say "  --join command to adopt the peer's key." >&2
      exit 1
    fi

    say ""
    say "Recording the peer in $CLIENT_CONFIG"
    merge_client_config "$PEER_NAME" "$PEER_URL" "$PEER_KEY" || exit 1

    say ""
    say "Verifying"
    VERIFY_RC=0
    verify_local || VERIFY_RC=1
    verify_peer "$PEER_NAME" "$PEER_URL" "$PEER_KEY" "$PEER_ROOT" || VERIFY_RC=1

    NAME="${OPT_NAME:-$(short_hostname)}"
    BLOB_OUT="$(blob_encode "$LOCAL_KEY" "$LOCAL_URL" "$NAME" "$LOCAL_ROOT")"

    if [ "$VERIFY_RC" != "0" ]; then
      say ""
      hr
      say "Pairing is INCOMPLETE. This machine is installed and $CLIENT_CONFIG"
      say "now lists \"$PEER_NAME\", but a check above failed -- read it, fix it,"
      say "then re-run:"
      say "    ./setup.sh --peer $BLOB_OUT"
      say "on THIS machine to re-verify without reinstalling anything."
      hr
      exit 1
    fi

    print_blob_block "--peer" "$BLOB_OUT" \
      "DONE on this machine (\"$NAME\", $LOCAL_URL), and \"$PEER_NAME\" ran a real turn for us. Run this LAST line back on \"$PEER_NAME\":" \
      "It only records this machine there and verifies both directions -- it installs nothing."
    ;;

  # ------------------------------------------------- finish on machine 1 -----
  peer)
    say "Claude OPP setup -- recording a peer (no install)"
    say ""

    DECODED="$(blob_decode "$BLOB")" || exit 1
    PEER_KEY="$(printf '%s\n' "$DECODED" | sed -n 1p)"
    PEER_URL="$(printf '%s\n' "$DECODED" | sed -n 2p)"
    PEER_NAME="$(printf '%s\n' "$DECODED" | sed -n 3p)"
    PEER_ROOT="$(printf '%s\n' "$DECODED" | sed -n 4p)"

    preflight
    require_local_config

    if [ "$LOCAL_KEY" != "$PEER_KEY" ]; then
      say "ERROR: the key in this blob is not the key this machine's daemon uses." >&2
      say "  This machine's key ends with: ...$(printf '%s' "$LOCAL_KEY" | tail -c 6)" >&2
      say "  The blob's key ends with:     ...$(printf '%s' "$PEER_KEY" | tail -c 6)" >&2
      say "  You are probably pasting a blob from a machine that was set up" >&2
      say "  independently instead of with './setup.sh --join <blob from here>'." >&2
      say "  Re-run setup on that machine with:  ./setup.sh --key $LOCAL_KEY" >&2
      exit 1
    fi

    say "Recording the peer in $CLIENT_CONFIG"
    merge_client_config "$PEER_NAME" "$PEER_URL" "$PEER_KEY" || exit 1

    say ""
    say "Verifying"
    VERIFY_RC=0
    verify_local || VERIFY_RC=1
    verify_peer "$PEER_NAME" "$PEER_URL" "$PEER_KEY" "$PEER_ROOT" || VERIFY_RC=1

    say ""
    hr
    if [ "$VERIFY_RC" = "0" ]; then
      say "Bridge complete, verified in both directions."
      say ""
      say "  This machine : $LOCAL_URL"
      say "  Peer         : $PEER_NAME at $PEER_URL"
      say "  Peers file   : $CLIENT_CONFIG"
      say ""
      say "Try it:"
      say "    node bridge/client.js health $PEER_NAME"
      say "    node bridge/client.js run $PEER_NAME --repo <dir on $PEER_NAME> \"say hi\""
      hr
    else
      say "A check above failed, so the bridge is not verified in this direction."
      say "Fix what it named, then re-run the same ./setup.sh --peer <blob> line."
      say "Nothing needs reinstalling."
      hr
      exit 1
    fi
    ;;
esac
