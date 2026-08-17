# Contributing

Bug reports, fixes, and small focused features are welcome. Please open an
issue before a large change so we can agree on the shape of it.

## Hard constraints

These are not style preferences; the daemon is deployed by copying one file
onto a machine and running it under a service manager.

- **Zero npm dependencies.** Node standard library only, in the daemon, the
  client, the MCP server, and the shared module. There is no `package.json` to
  install and there should not be one.
- **ASCII only.** No smart quotes, em dashes, arrows, or emoji in any source
  file or installer. Windows consoles and PowerShell here-strings mangle
  non-ASCII bytes, and that failure mode is painful to debug remotely.
- **Node 18 or newer.** Do not use APIs that need anything later without saying
  so in the pull request.
- **`node --check` must pass** on every changed JavaScript file:

  ```sh
  node --check bridge/daemon.js
  node --check bridge/client.js
  node --check bridge/common.js
  node --check bridge/mcp_server.js
  ```

- **`bridge/daemon.js` must not import `bridge/common.js`.** The daemon stays a
  standalone single file so it can be dropped onto a machine on its own.

## Running a daemon locally

You do not need a second machine or a VPN to develop. Point the daemon at a
throwaway config bound to loopback.

```sh
mkdir -p /tmp/bridge-dev
cat > /tmp/bridge-dev/config.json <<'EOF'
{
  "port": 4848,
  "bind": "127.0.0.1",
  "key": "devkey",
  "allowedRoots": ["/tmp/bridge-dev/repo"],
  "permissionArgs": ["--dangerously-skip-permissions"],
  "defaultModel": null,
  "maxTurnMs": 600000,
  "rotateWarnTokens": 100000
}
EOF
mkdir -p /tmp/bridge-dev/repo && git init -q /tmp/bridge-dev/repo

node bridge/daemon.js --config /tmp/bridge-dev/config.json
```

`BRIDGE_CONFIG=/tmp/bridge-dev/config.json` works instead of `--config`.

In another shell, give the client a matching config and talk to it:

```sh
mkdir -p ~/.claude-bridge
cat > ~/.claude-bridge/client.json <<'EOF'
{ "key": "devkey", "machines": { "local": "http://127.0.0.1:4848" } }
EOF

node bridge/client.js health local
node bridge/client.js run local --repo /tmp/bridge-dev/repo "say OK"
node bridge/client.js sessions local
```

Notes for local development:

- Binding `127.0.0.1` is fine for development only. Never ship a config that
  binds anything but a private network address, and never `0.0.0.0`.
- A local dev daemon still runs real Claude Code turns and still bills your
  subscription. Keep `allowedRoots` pointed at the throwaway repo.
- Daemon state and logs go next to the config
  (`/tmp/bridge-dev/daemon.log`, `sessions.json`, `transcript.jsonl`), so a dev
  run cannot disturb a real install in `~/.claude-bridge/`.

## Pull requests

- One concern per pull request.
- Say which platforms you actually ran it on. The installers differ per
  platform and are easy to break blind.
- Update the README and `docs/TROUBLESHOOTING.md` when behavior, config keys,
  or failure messages change.
