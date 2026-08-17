#!/usr/bin/env bash
# Claude OPP Linux installer -- systemd *user* service.
#
#   bash deploy/install-linux.sh                  install or re-install (idempotent)
#   bash deploy/install-linux.sh --key <hex>      install using an existing shared key
#   bash deploy/install-linux.sh --root <dir>     allow turns only under <dir> (default: $HOME/projects)
#   bash deploy/install-linux.sh --uninstall      stop, disable and remove the service
#
# The service runs as your user (not root) and is enabled with
# `systemctl --user enable --now claude-bridge`. A user service only runs while
# the user has a session, so for a headless always-on machine also run:
#
#   loginctl enable-linger $USER
#
# This installer offers to do that for you at the end.
#
# SECURITY: the Claude OPP daemon executes `claude -p` turns on this machine
# on behalf of anyone who knows the shared key. That is remote code execution by
# design. It must only ever listen on a private network (Tailscale or an
# equivalent overlay/VPN). This installer never binds 0.0.0.0.
set -euo pipefail

SERVICE="claude-bridge"
UNIT_NAME="$SERVICE.service"
STATE_DIR="$HOME/.claude-bridge"
CONFIG="$STATE_DIR/config.json"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_DST="$UNIT_DIR/$UNIT_NAME"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
DAEMON="$REPO_ROOT/bridge/daemon.js"

PROVIDED_KEY=""
ALLOWED_ROOT=""   # resolved below: defaults to ~/projects, else --root is required
DO_UNINSTALL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --uninstall) DO_UNINSTALL=1; shift ;;
    --key) PROVIDED_KEY="${2:-}"; [ -n "$PROVIDED_KEY" ] || { echo "ERROR: --key needs a value" >&2; exit 1; }; shift 2 ;;
    --root) ALLOWED_ROOT="${2:-}"; [ -n "$ALLOWED_ROOT" ] || { echo "ERROR: --root needs a value" >&2; exit 1; }; shift 2 ;;
    -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
    *) echo "ERROR: unknown argument: $1 (try --help)" >&2; exit 1 ;;
  esac
done

if ! command -v systemctl >/dev/null 2>&1; then
  echo "ERROR: systemctl not found -- this installer targets systemd systems." >&2
  echo "  On a non-systemd distro, run the daemon yourself under your own" >&2
  echo "  supervisor:  node $DAEMON" >&2
  exit 1
fi

# ---------- uninstall ----------
if [ "$DO_UNINSTALL" = "1" ]; then
  echo "Uninstalling $UNIT_NAME ..."
  systemctl --user disable --now "$SERVICE" 2>/dev/null || true
  rm -f "$UNIT_DST"
  systemctl --user daemon-reload 2>/dev/null || true
  echo "Service removed."
  echo "Config and logs were left in $STATE_DIR (delete manually if you want them gone)."
  echo "Lingering (if you enabled it) is still on: loginctl disable-linger $USER"
  exit 0
fi

# ---------- preconditions ----------
if [ ! -f "$DAEMON" ]; then
  echo "ERROR: daemon not found at $DAEMON" >&2
  echo "  Run this script from inside a full clone of the repo:" >&2
  echo "    git clone <repo-url> && bash <repo>/deploy/install-linux.sh" >&2
  exit 1
fi

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "ERROR: 'node' was not found on PATH." >&2
  echo "  Install Node.js 18 or newer (https://nodejs.org or your package manager)" >&2
  echo "  and re-run this script from the same shell." >&2
  exit 1
fi

CLAUDE_BIN="$(command -v claude || true)"
if [ -z "$CLAUDE_BIN" ]; then
  echo "ERROR: 'claude' (Claude Code CLI) was not found on PATH." >&2
  echo "  Install it first: npm install -g @anthropic-ai/claude-code" >&2
  echo "  Then run 'claude' once and sign in -- the daemon cannot log in for you." >&2
  exit 1
fi

# ---------- does claude ACTUALLY run a turn? ----------
# Non-fatal on purpose: installing before logging in is a legitimate order of
# operations. But it must be loud, because the failure it prevents (every remote
# turn hanging or 401ing) shows up much later and looks like a network problem.
#
# 'claude auth status' has been observed reporting a stale "logged in" against
# credentials that fail on every real turn, so the only trustworthy check is
# running a turn.
CLAUDE_PROBE_TIMEOUT=120

# run_with_timeout <seconds> <command...> -- returns the command's exit code, or
# 124 if it had to be killed. Written by hand so this installer does not depend
# on coreutils `timeout` being present.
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

PROBE_OUT="$(mktemp "${TMPDIR:-/tmp}/claude-bridge-probe.XXXXXX")"
claude_probe() { "$CLAUDE_BIN" -p "say OK" >"$PROBE_OUT" 2>&1; }
PROBE_RC=0
run_with_timeout "$CLAUDE_PROBE_TIMEOUT" claude_probe || PROBE_RC=$?
if [ "$PROBE_RC" = "0" ] && [ -s "$PROBE_OUT" ]; then
  echo "Claude Code login check: OK (a real turn completed)"
else
  echo
  echo "############################################################"
  if [ "$PROBE_RC" = "124" ]; then
    echo "WARNING: 'claude -p \"say OK\"' did not finish in ${CLAUDE_PROBE_TIMEOUT}s."
  else
    echo "WARNING: 'claude -p \"say OK\"' failed (exit $PROBE_RC)."
  fi
  echo "Claude Code is installed here but could not complete a turn, so every"
  echo "remote turn dispatched to this machine will hang or fail."
  echo "The usual cause is that nobody is logged in here, or the login expired."
  echo
  echo "  Fix:  claude          then, inside it:  /login"
  echo "        (a browser opens; a human must finish the sign-in)"
  echo
  echo "Note: 'claude auth status' can report a stale \"logged in\" and cannot be"
  echo "trusted -- only a real turn proves it, which is what this check does."
  echo "What the probe printed:"
  sed -e 's/^/    /' "$PROBE_OUT" 2>/dev/null | head -n 8
  echo
  echo "Continuing with the install anyway. Log in, then verify with:"
  echo "    claude -p \"say OK\""
  echo "############################################################"
  echo
fi
rm -f "$PROBE_OUT"

# Blast-radius default. A turn runs with --dangerously-skip-permissions inside
# allowedRoots, so defaulting to all of $HOME would expose ssh keys, cloud
# credentials and browser data to any machine holding the shared key.
if [ -z "$ALLOWED_ROOT" ]; then
  if [ -d "$HOME/projects" ]; then
    ALLOWED_ROOT="$HOME/projects"
    echo "No --root given; defaulting to $ALLOWED_ROOT"
  else
    echo "ERROR: no --root given and $HOME/projects does not exist." >&2
    echo "Pass the directory this machine should allow remote turns in, e.g.:" >&2
    echo "  bash deploy/install-linux.sh --root \"$HOME/code\"" >&2
    echo "Use --root \"$HOME\" only if you accept that remote turns can read and" >&2
    echo "write everything in your home directory, including credentials." >&2
    exit 1
  fi
fi

if [ ! -d "$ALLOWED_ROOT" ]; then
  echo "ERROR: --root directory does not exist: $ALLOWED_ROOT" >&2
  exit 1
fi
ALLOWED_ROOT="$(cd "$ALLOWED_ROOT" && pwd)"

if ! systemctl --user show-environment >/dev/null 2>&1; then
  echo "ERROR: no systemd user instance is available for this session." >&2
  echo "  Over SSH this usually means the user manager is not running yet. Try:" >&2
  echo "    loginctl enable-linger $USER && systemctl --user status" >&2
  echo "  or log in on a normal session and re-run this script." >&2
  exit 1
fi

# ---------- state dir + config ----------
mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"

gen_key() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 24
  else
    "$NODE_BIN" -e 'console.log(require("crypto").randomBytes(24).toString("hex"))'
  fi
}

if [ ! -f "$CONFIG" ]; then
  if [ -n "$PROVIDED_KEY" ]; then
    KEY="$PROVIDED_KEY"
  else
    KEY="$(gen_key)"
  fi
  # claudePath is pinned at install time on purpose: systemd starts the service
  # with a minimal environment that does not include nvm or other
  # version-manager shims, so resolving `claude` at runtime would fail there.
  cat > "$CONFIG" <<EOF
{
  "port": 4747,
  "bind": "TAILSCALE",
  "key": "$KEY",
  "allowedRoots": ["$ALLOWED_ROOT"],
  "claudePath": "$CLAUDE_BIN",
  "permissionArgs": ["--dangerously-skip-permissions"],
  "defaultModel": null,
  "maxTurnMs": 5400000,
  "rotateWarnTokens": 100000
}
EOF
  chmod 600 "$CONFIG"
  echo "Wrote new config: $CONFIG"
else
  echo "Config already exists, keeping it as-is: $CONFIG"
  if [ -n "$PROVIDED_KEY" ]; then
    echo "  (--key ignored; edit the file by hand to change the shared key)"
  fi
fi

read_cfg() {
  "$NODE_BIN" -e '
    const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const v = c[process.argv[2]];
    console.log(v === undefined || v === null ? "" : String(v));
  ' "$CONFIG" "$1"
}

KEY="$(read_cfg key)"
BIND="$(read_cfg bind)"
PORT="$(read_cfg port)"
[ -n "$PORT" ] || PORT=4747
if [ -z "$KEY" ]; then
  echo "ERROR: $CONFIG has no \"key\". Add one (openssl rand -hex 24) and re-run." >&2
  exit 1
fi
if [ "$BIND" = "0.0.0.0" ]; then
  echo "ERROR: $CONFIG binds 0.0.0.0. That exposes remote code execution to your" >&2
  echo "  whole network. Set \"bind\" back to \"TAILSCALE\" or a private IP." >&2
  exit 1
fi

# ---------- write the unit ----------
# StandardOutput=append: needs systemd 240+. On older systemd fall back to the
# journal (read it with: journalctl --user -u claude-bridge -f).
SYSTEMD_VER="$(systemctl --version 2>/dev/null | head -n1 | awk '{print $2}' | tr -cd '0-9')"
if [ -n "$SYSTEMD_VER" ] && [ "$SYSTEMD_VER" -ge 240 ] 2>/dev/null; then
  LOG_OUT="append:$STATE_DIR/systemd.log"
  LOG_ERR="append:$STATE_DIR/systemd.log"
else
  LOG_OUT="journal"
  LOG_ERR="journal"
fi

mkdir -p "$UNIT_DIR"
cat > "$UNIT_DST" <<EOF
[Unit]
Description=Claude OPP daemon (headless Claude Code turns over a private network)
After=network-online.target

[Service]
Type=simple
ExecStart=$NODE_BIN $DAEMON
WorkingDirectory=$HOME
Restart=always
RestartSec=5
# systemd does not inherit your login shell PATH; keep the common bin dirs.
Environment=PATH=/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin
Environment=HOME=$HOME
StandardOutput=$LOG_OUT
StandardError=$LOG_ERR

[Install]
WantedBy=default.target
EOF
echo "Wrote unit: $UNIT_DST"

systemctl --user daemon-reload
systemctl --user enable --now "$SERVICE"
systemctl --user restart "$SERVICE"
echo "Service enabled and started: $UNIT_NAME"

sleep 1

# ---------- health check ----------
TS_IP=""
if command -v tailscale >/dev/null 2>&1; then
  TS_IP="$(tailscale ip -4 2>/dev/null | head -n1 || true)"
fi

check_health() {
  # 200 or 401 both prove the daemon is alive: every route requires the header.
  local code
  code="$(curl -s -o /dev/null -w '%{http_code}' -m 3 \
          -H "x-bridge-key: $KEY" "http://$1:$PORT/health" || true)"
  [ "$code" = "200" ] || [ "$code" = "401" ]
}

REACHABLE=""
if command -v curl >/dev/null 2>&1; then
  if [ -n "$TS_IP" ] && check_health "$TS_IP"; then
    REACHABLE="$TS_IP"
    echo "Health check OK on $TS_IP:$PORT (private-network bind)"
  elif check_health "127.0.0.1"; then
    REACHABLE="127.0.0.1"
    echo "Health check OK on 127.0.0.1:$PORT"
  fi
else
  echo "NOTE: curl not installed, skipping the health check."
fi

if [ -z "$REACHABLE" ]; then
  echo
  echo "WARNING: the daemon did not answer yet."
  if [ "$BIND" = "TAILSCALE" ]; then
    echo "  bind=TAILSCALE, so 127.0.0.1 will not answer once a tailnet IP exists."
    if [ -z "$TS_IP" ]; then
      echo "  No private-network IP found. Is Tailscale installed and running?"
      echo "  Without it the daemon falls back to 127.0.0.1 and the other machine"
      echo "  will not be able to reach it."
    fi
  fi
  echo "  Status: systemctl --user status $SERVICE"
  echo "  Logs  : journalctl --user -u $SERVICE -n 50  (and $STATE_DIR/daemon.log)"
fi

# ---------- linger ----------
LINGER="no"
if command -v loginctl >/dev/null 2>&1; then
  LINGER="$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || echo "no")"
fi

# ---------- next steps ----------
BASE_URL="http://${REACHABLE:-<this-machine-private-ip>}:$PORT"

echo
echo "============================================================"
echo "Claude OPP is installed on this machine."
echo
echo "  Service : $UNIT_NAME (systemd user service, Restart=always)"
echo "  Node    : $NODE_BIN"
echo "  Daemon  : $DAEMON"
echo "  Claude  : $CLAUDE_BIN"
echo "  Config  : $CONFIG"
echo "  Roots   : $ALLOWED_ROOT"
echo "  URL     : $BASE_URL"
echo
if [ "$LINGER" != "yes" ]; then
  echo "ACTION REQUIRED: lingering is OFF for $USER."
  echo "  A systemd *user* service stops when your last session ends, so after a"
  echo "  reboot or SSH logout the bridge would be down. Enable lingering once:"
  echo
  echo "      loginctl enable-linger $USER"
  echo
else
  echo "Lingering is enabled for $USER, so the service survives logout and reboot."
  echo
fi
echo "SHARED KEY (same key on every machine in your bridge):"
echo
echo "    $KEY"
echo
echo "Next steps"
echo "  1. Install the bridge on your other machine with this same key:"
echo "       Linux   : bash deploy/install-linux.sh --key $KEY"
echo "       macOS   : bash deploy/install-macos.sh --key $KEY"
echo "       Windows : powershell -ExecutionPolicy Bypass -File deploy\\install-windows.ps1 -Key $KEY"
echo "  2. On each machine create ~/.claude-bridge/client.json so your local"
echo "     Claude Code sessions know where to dispatch work, for example:"
echo
echo "       {"
echo "         \"key\": \"$KEY\","
echo "         \"machines\": {"
echo "           \"server\": \"$BASE_URL\","
echo "           \"laptop\": \"http://<other-machine-private-ip>:$PORT\""
echo "         }"
echo "       }"
echo
echo "     The machine names are yours to choose. Use the private-network IPs"
echo "     (e.g. 'tailscale ip -4' on each machine), never a public address."
echo "  3. Verify from the other machine:"
echo "       node bridge/client.js health <machine-name>"
echo
echo "SECURITY: this daemon runs Claude Code turns with permission prompts"
echo "disabled. Anyone holding the key can execute code as you. Keep the key"
echo "secret and keep the daemon on a private network only."
echo "============================================================"
