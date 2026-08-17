# Troubleshooting

Start here: `~/.claude-bridge/daemon.log` on the machine that is misbehaving.
The daemon logs its bind address, resolved claude path, `allowedRoots`, and
every turn it starts and finishes.

Service managers capture startup crashes separately, because a daemon that dies
before opening its log file writes nothing to `daemon.log`:

- macOS: `~/.claude-bridge/launchd.log`
- Linux: `journalctl --user -u claude-bridge`
- Windows: the Scheduled Task's last result, plus any stdout redirect the
  installer configured

## The daemon will not start

**`EADDRINUSE`.** Another instance already holds the port.

```sh
# macOS
launchctl bootout gui/$(id -u)/com.claude-bridge
# Linux
systemctl --user stop claude-bridge
```

```powershell
# Windows
schtasks /end /tn ClaudeBridge
```

Then check for stray `node` processes still holding the port, kill them, and
start the service again. If you actually want two daemons on one machine, give
the second one a different `port` and a different config path.

**`FATAL: config ... has no "key"`.** The daemon refuses to start without a
shared key, because a keyless daemon would be unauthenticated remote code
execution. Add a `key` to `~/.claude-bridge/config.json`, or re-run the
installer. Every machine must use the same key.

**`FATAL: cannot read config`.** The file is missing or is not valid JSON. A
trailing comma is the usual cause. Validate it:

```sh
node -e "JSON.parse(require('fs').readFileSync(process.env.HOME + '/.claude-bridge/config.json','utf8')); console.log('ok')"
```

**`WARNING: config.claudePath ... does not exist`.** The pinned path is wrong,
so the daemon falls back to probing. Fix `claudePath` to the real absolute path
(`command -v claude`, or `where claude.cmd` on Windows) and restart.

**Health check fails immediately after install.** With `bind: "TAILSCALE"` the
daemon does not listen on `127.0.0.1`, so curling loopback proves nothing. Curl
the machine's private-network address instead. If the private network was down
when the daemon started, it logs loudly and falls back to `127.0.0.1`; bring
the network up and restart the daemon.

## Cannot reach another machine

Work outward from the network.

1. **Is the tailnet up on both ends?** `tailscale status` on each machine. Ping
   the other machine's private IP. If ping fails, nothing else here matters.
2. **Is the URL right?** `~/.claude-bridge/client.json` must use the private IP
   and the daemon's port. A trailing slash or a public hostname will not work.
3. **Is the port open?** A host firewall is the usual culprit: macOS
   application firewall, `ufw`/`firewalld` on Linux, Windows Defender Firewall
   on Windows. Allow inbound TCP on the daemon port from the private network
   interface only - never from the public profile.
4. **401 authentication failed.** The keys do not match. `key` in the caller's
   `client.json` must be byte-identical to `key` in the target's `config.json`.
   Copy-paste errors and trailing whitespace are the usual cause. Note that
   `/health` also requires the key, so a 401 there is a key problem, not a
   daemon problem.
5. **Connection refused.** The daemon is not running or is bound somewhere
   else. Check the bind line at the top of `daemon.log`.

## `claude not found`

The daemon probes for the claude executable at startup. Under launchd,
systemd, or Task Scheduler the PATH is minimal and does not include nvm,
asdf, or other version-manager shims, so a claude that works in your
interactive shell can be invisible to the service.

Fix it by pinning the absolute path in `config.json`:

```json
{ "claudePath": "/home/you/.local/bin/claude" }
```

On Windows, that is usually
`C:\Users\you\AppData\Roaming\npm\claude.cmd` or
`C:\Users\you\.local\bin\claude.exe`.

Also note the claude npm package migrated to a native binary: newer versions
install the real executable under `~/.local/bin` and leave the npm package as a
thin wrapper with no `cli.js`. The daemon probes the native path first for
exactly this reason. If the migration happened while the daemon was running,
restart the daemon.

## Authentication expired

Symptom: turns fail fast with an authentication error, or fail after a few
minutes of internal retries, on one machine only.

**`claude auth status` is not a reliable check.** It can report
`loggedIn: true` from a stale credential record whose token is already dead.
The only trustworthy test is running a real turn on that machine:

```sh
claude -p "say OK"
```

If that fails, log in interactively on that machine:

```sh
claude /login
```

Nothing on the calling machine can fix an expired credential on the remote
machine. You have to get a shell there.

## A turn hangs

**Waiting on a permission prompt.** Headless `claude -p` will wait forever for
an approval nothing can answer. This is why the default `permissionArgs` is
`["--dangerously-skip-permissions"]`. If you removed that flag, put it back and
control your blast radius with a narrow `allowedRoots` instead, or use an
alternative permission mode you have verified works headlessly.

**Client timeout versus turn timeout.** These are different limits:

- `--timeout <sec>` (CLI) / `timeout_sec` (MCP) is how long to *wait* for the
  result. When it expires you get a job id back and the turn keeps running.
  Poll it with `node bridge/client.js job <machine> <jobId>`, or watch it.
- `maxTurnMs` in the remote daemon's config is how long the turn may *run*.
  Past it the process is killed and the job comes back as an error with a tail
  of stderr. Raise it on the remote machine for genuinely long jobs.

**Queued behind another turn.** Turns against the same repo serialize, across
all labels, because the lock protects the git working tree. `health` shows
active and queued counts; `watch` shows which turn holds the repo.

## `watch` says there is no `/jobs` endpoint

That daemon predates live job streaming. Update `bridge/daemon.js` on the
remote machine and restart the service. Turns still work against an old daemon;
you just cannot watch them.

The same applies to a message about the v1 `/sessions` API: the client is newer
than the daemon, so that machine has no labels and no token accounting. Turns
still run, all on the `default` thread. Update the daemon there.

## Sessions behave oddly

**A session forgot everything.** Two normal causes:

- The repo's git branch changed since the last turn. The daemon deliberately
  starts a new session rather than resuming context that describes a different
  branch. Non-git directories skip this check.
- Someone passed `--new` / `new_session: true`, or ran `reset`.

**Two tasks are contaminating each other.** They are sharing a label. Give each
task its own label; do not clone the repo again.

**Context looks impossibly large or keeps climbing.** `ctx=` is the true
context read from the session transcript's final API call, so it should track
the conversation and can drop after a compaction. `cost=` is cumulative across
the whole session and only ever climbs - that one is spend, not fullness.

**Reset one thread:**

```sh
node bridge/client.js reset server --repo /home/you/projects/app --label api
```

**Reset every thread for a repo:**

```sh
node bridge/client.js reset server --repo /home/you/projects/app --all-labels
```

Write a handoff doc before resetting anything you still care about; see the
README section on rotation.

**Inspect what is stored:**

```sh
node bridge/client.js sessions server --json
```

Rows marked with a leading `!` are over the rotation threshold.

## `repo is outside allowedRoots` (HTTP 400)

The path you passed is not under any entry in the remote daemon's
`allowedRoots`. Check three things: the path is absolute, it exists on the
*remote* machine, and it is really under a configured root. The daemon resolves
symlinks before comparing, so a symlinked path that points outside the roots is
correctly rejected. Widen `allowedRoots` only as much as you must, and restart
the daemon after editing the config.
