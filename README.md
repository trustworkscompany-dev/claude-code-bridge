# claude-bridge

claude-bridge lets Claude Code sessions on different machines send each other
work. Each machine runs a small zero-dependency Node daemon on a private
network (Tailscale or an equivalent overlay VPN). A session on machine A
dispatches a prompt to machine B, where it runs as a real headless Claude Code
turn (`claude -p`) inside a target repo, with tools, and the result comes back
to A. It replaces copy-pasting prompts and output between two computers. It
ships a CLI and an MCP server, so from inside Claude Code the other machine
becomes a callable tool.

## What it looks like

Dispatch a turn from your laptop to a build server and wait for the answer:

```sh
node bridge/client.js run server --repo /home/you/projects/app "run the test suite and summarize the failures"
```

```
[server /home/you/projects/app label=default 6f1c1e0a-... 48213ms]
3 tests fail, all in tests/parser_test.js. Each one passes a bare string where
the parser now expects a token array; the change landed in src/parser.js:88.
Fix is mechanical: wrap the argument in tokenize().
[label=default turns=4 ctx=41.2K cost=$0.31]
```

While a turn is in flight, watch what the remote session is doing:

```sh
node bridge/client.js watch server
```

```
/ server (server)   active: 1   queued: 0

  [RUNNING] default  1m12s  tools:9  ctx 41.2K
    repo: /home/you/projects/app
    task: run the test suite and summarize the failures
      . bash: npm test
      . read tests/parser_test.js
      . read src/parser.js
      . subagent: Explore

  recent:
    ok  docs  3m41s  tools:22

  ctrl-c to stop watching (this does NOT stop the turns)
```

## Architecture

```
  workstation                                  server
  ------------------------------               ------------------------------
  Claude Code session                          Claude Code session
      |                                            |
      | MCP (stdio)                                | MCP (stdio)
      v                                            v
  bridge/mcp_server.js  ---+                   bridge/mcp_server.js ---+
  bridge/client.js      ---+                   bridge/client.js     ---+
                           |   private network (Tailscale)             |
                           |   HTTP + x-bridge-key header              |
                           +----------->  daemon.js :4747  <-----------+
                                          (one per machine)
                                              |
                                              v
                                    claude -p (cwd = target repo,
                                    session resumed per repo+label)
```

Both daemons are the same file (`bridge/daemon.js`, single file, Node stdlib
only). Every machine can call every other machine; there is no server role and
no client role. Per-machine state lives in `~/.claude-bridge/`:
`config.json`, `sessions.json`, `transcript.jsonl`, `daemon.log`.

## Requirements

- Node.js 18 or newer on every machine.
- Claude Code installed **and logged in** on every machine that will run turns.
  The daemon cannot log in for you. Verify with an actual turn, not with
  `claude auth status` (see Known limitations).
- A private network between the machines: Tailscale, WireGuard, or any
  equivalent overlay VPN. The daemon must never be reachable from the internet.

## Install

Install the daemon on every machine that should be able to *receive* work.
Install the client config on every machine that should be able to *send* it.
Most people do both on both machines.

All machines share one key. Generate it once on the first machine and reuse it
everywhere else.

### 1. Clone the repo on each machine

```sh
git clone https://github.com/trustworkscompany-dev/claude-code-bridge.git
cd claude-code-bridge
```

### 2. Install the daemon

**macOS** (installs a per-user launchd LaunchAgent):

```sh
bash deploy/install-macos.sh --root /home/you/projects
```

**Linux** (installs a systemd user service):

```sh
bash deploy/install-linux.sh --root /home/you/projects
```

**Windows** (registers a Scheduled Task), in PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File deploy\install-windows.ps1 -RepoRoot C:\Users\you\projects
```

On the first machine, the installer generates a shared key with
`openssl rand -hex 24`, writes `~/.claude-bridge/config.json` (mode 600),
starts the daemon, health-checks it, and prints the key. Copy that key.

On every later machine, pass the same key so all daemons agree:

```sh
bash deploy/install-linux.sh --key <key-from-machine-1> --root /home/you/projects
```

```powershell
powershell -ExecutionPolicy Bypass -File deploy\install-windows.ps1 -Key <key-from-machine-1> -RepoRoot C:\Users\you\projects
```

`--root` (`-RepoRoot` on Windows) sets `allowedRoots`: turns can only run in
repos under that directory. If you omit it, the installer uses `~/projects` when
that exists, and otherwise refuses to install until you name a directory — it
will not silently expose your whole home directory.

Keep it as narrow as you can live with. A turn runs with
`--dangerously-skip-permissions` inside `allowedRoots`, so pointing it at `$HOME`
means any machine holding the shared key can read and write your SSH keys, cloud
credentials, and browser data. That may be an acceptable trade on a private
tailnet you fully control; make it deliberately, not by accident.

Re-running an installer is safe; it leaves an existing config alone. Each installer takes an uninstall flag
(`--uninstall`, or `-Uninstall` on Windows) that stops and removes the service
but leaves your config and logs in place.

### 3. Write the client config on each calling machine

Create `~/.claude-bridge/client.json` (on Windows,
`%USERPROFILE%\.claude-bridge\client.json`):

```json
{
  "key": "<the same shared key>",
  "machines": {
    "workstation": "http://<workstation-private-ip>:4747",
    "server": "http://<server-private-ip>:4747"
  }
}
```

The names on the left are what you type on the command line. Use the private
network address of each machine, never a public one.

### 4. Check it

```sh
node bridge/client.js health server
node bridge/client.js run server --repo /home/you/projects/app "say OK"
```

## Usage

### CLI

```sh
# Run a turn on another machine in a specific repo (continues that repo's default session)
node bridge/client.js run server --repo /home/you/projects/app "run the release checks"

# Same repo, separate conversation with its own memory
node bridge/client.js run server --repo /home/you/projects/app --label ci-triage "why is the build failing"

# Fresh session, cheaper model, return immediately with a job id
node bridge/client.js run server --repo /home/you/projects/app \
  --model claude-haiku-4-5-20251001 --new --no-wait "list failing tests"

# Poll a job returned by --no-wait (or by a wait timeout)
node bridge/client.js job server <jobId>

# Longer server-side wait for a long turn (seconds; default 600)
node bridge/client.js run server --repo /home/you/projects/app --timeout 3600 "refactor the parser"

# Housekeeping
node bridge/client.js health server
node bridge/client.js sessions server
node bridge/client.js reset server --repo /home/you/projects/app
node bridge/client.js reset server --repo /home/you/projects/app --label ci-triage
node bridge/client.js reset server --repo /home/you/projects/app --all-labels

# Prompt from stdin; raw JSON output
echo "summarize recent commits" | node bridge/client.js run server \
  --repo /home/you/projects/app --stdin --json
```

Exit codes: `0` turn completed, `1` turn returned an error, `2`
transport/auth/config failure.

### MCP (use it from inside Claude Code)

```sh
claude mcp add bridge -- node /home/you/claude-bridge/bridge/mcp_server.js
```

On Windows:

```sh
claude mcp add bridge -- node C:/Users/you/claude-bridge/bridge/mcp_server.js
```

That exposes five tools to the session:

- `bridge_run` - run a remote turn.
  `{machine, repo, prompt, model?, session_label?, new_session?, timeout_sec?}`.
  Returns the remote result text after a header line such as
  `[server /home/you/projects/app label=ci-triage session=<id> 7710ms ctx=87.0K turns=12]`,
  so the calling model always sees how full that session is. If the session is
  at or over the rotation threshold, an explicit rotation instruction follows on
  its own line. If the wait times out, it returns the job id and says the job is
  still running.
- `bridge_job` - poll a job by id.
- `bridge_sessions` - list stored sessions on a machine (repo, label, turns,
  context size, cost, last update), plus the rotation threshold and which
  sessions are over it.
- `bridge_health` - daemon health, claude version, active and queued jobs.
- `bridge_reset` - drop a stored session.
  `{machine, repo, session_label?, all_labels?}`.

A dispatched prompt runs as a full Claude Code turn, so it can tell the remote
session to fan out its own subagents. One call can become a whole remote agent
tree, which is much cheaper than many round trips across the bridge.

## Sessions, labels, and rotation

### Session continuity

The daemon stores one Claude Code session id per **repo path + label**
(`sessions.json`) and resumes it on the next turn with `--resume`. Consecutive
prompts against the same repo and label share context.

Before resuming, the daemon runs `git rev-parse --abbrev-ref HEAD` in the repo.
If the branch differs from the one recorded at the last turn, it starts a new
session instead of resuming: a session full of context about one branch is
stale and misleading on another. Non-git directories skip the check. You can
also force a fresh session with `--new` (CLI) or `new_session: true` (MCP), or
delete the stored session with `reset`.

### Labels: many threads per repo

The default label is `default`, so anything that does not pass a label behaves
as if labels did not exist.

```sh
node bridge/client.js run server --repo /home/you/projects/app --label api "..."
node bridge/client.js run server --repo /home/you/projects/app --label docs "..."
```

Those are two independent conversations with separate memory inside the same
working tree. Labels must match `[A-Za-z0-9._-]` and be 1-64 characters.

**Do not create a second repo just to get an isolated conversation.** That
duplicates the checkout, splits the git history you care about, and multiplies
disk and sync burden. Use a label per task.

Labels do **not** buy parallelism. The daemon's mutex is per **repo**, so turns
against the same repo queue FIFO regardless of label - the lock protects the
shared git working tree. Labels give separate memory, not concurrent writes.
Use different repos when you genuinely need turns to run at the same time.

### Context accounting

Every turn reports the true current context size of its session, and the
clients show it (`ctx=41.2K`).

The obvious way to get that number is wrong, and it is worth knowing why. The
`usage` object in claude's result JSON **aggregates every internal API call made
during the turn**. A turn that calls many tools makes many API calls, so its
aggregate input tokens are far larger than the conversation actually is. In
testing, a tool-heavy turn reported 67.5K while sitting between two turns that
reported 33K. Context that falls is impossible, and that is how the bug was
caught.

The daemon instead reads the last assistant entry in the session's own
transcript under `~/.claude/projects/`. That entry carries the usage of the
**final** API call of the turn, whose prompt *is* the current conversation.
That is the honest number, and it is what `contextTokens` and the rotation
threshold use.

Aggregate usage is still correct for **cost**: summed across a turn it is
exactly what you were billed. The daemon keeps it as `cumulative` (input,
output, cache creation, cache read, `costUsd`) and reports it as `cost=`. Never
read a cumulative sum as a fullness signal.

### Rotation and handoff docs

When a session's context reaches `rotateWarnTokens` (default `100000`), the
daemon sets `rotateSuggested`. The CLI prints a `ROTATE:` line after the
result, the MCP header carries `ctx=` on every call and adds an explicit
rotation instruction when it fires, and `sessions` marks over-threshold rows
with a leading `!`.

Resetting a session throws its memory away, so hand that memory to the repo
first.

1. Ask the *same* label to write a handoff doc into the repo.

   ```sh
   node bridge/client.js run server --repo /home/you/projects/app --label api \
     "Write .bridge-handoff/api.md in this repo (create the dir if needed): current state, decisions and rationale, open questions, next steps, relevant file paths."
   ```

2. Reset that label.

   ```sh
   node bridge/client.js reset server --repo /home/you/projects/app --label api
   ```

3. Start the next turn fresh and point it at the doc. The new session starts
   near zero context and re-reads only what matters.

   ```sh
   node bridge/client.js run server --repo /home/you/projects/app --label api \
     "Read .bridge-handoff/api.md, then continue with the next step."
   ```

**Name the handoff doc after the label.** A repo with several labels needs
several docs (`.bridge-handoff/api.md`, `.bridge-handoff/docs.md`); if every
thread writes to one path, they overwrite each other's memory.

`--all-labels` drops every session for a repo at once and reports how many were
dropped. Use it when you are done with a repo entirely, not as part of a
rotation.

## Watching jobs

```sh
node bridge/client.js watch server              # refresh every 2s
node bridge/client.js watch server --interval 5
```

The daemon runs claude with `--output-format stream-json --verbose`, captures
the event stream per job, and serves it at `GET /jobs`. `watch` redraws in
place and shows, for each in-flight turn: label, elapsed time, tool-call count,
current context size, the task prompt, and a rolling feed of what the remote
session is doing right now (files read, bash commands, subagents spawned, tool
errors). Recently finished turns are listed below.

Ctrl-C stops watching. It does not stop the turns; they run on the remote
daemon and are unaffected by the watcher coming and going.

Against a daemon too old to have `/jobs`, `watch` says so and exits instead of
failing obscurely.

## Configuration reference

Daemon config lives at `~/.claude-bridge/config.json` (override with
`--config <path>` or the `BRIDGE_CONFIG` environment variable).

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `port` | number | `4747` | TCP port the daemon listens on. |
| `bind` | string | `"TAILSCALE"` | Address to bind. `"TAILSCALE"` resolves the machine's Tailscale IPv4 address. You can also give a literal private IP. Never `0.0.0.0`. |
| `key` | string | none (required) | Shared secret. Every request must send it as the `x-bridge-key` header. The daemon refuses to start without it. |
| `allowedRoots` | string[] | `[]` | Directories under which turns may run. A repo outside every root is rejected with 400. Empty means nothing is allowed. |
| `claudePath` | string | auto-probed | Absolute path to the claude executable. Pin it: service managers start the daemon with a minimal PATH that excludes version-manager shims. |
| `permissionArgs` | string[] | `["--dangerously-skip-permissions"]` | Extra arguments controlling permissions for headless turns. See Security before changing. |
| `defaultModel` | string or null | `null` | Model used when a request does not name one. Set a cheap model on a machine that mostly does mechanical work. |
| `maxTurnMs` | number | `5400000` (90 min) | Hard wall-clock limit for one turn; the process is killed past it. The installers write this value. If the key is absent entirely, the daemon falls back to 1800000 (30 min). |
| `rotateWarnTokens` | number | `100000` | Context size at which the daemon starts telling you to rotate the session. |

Client config lives at `~/.claude-bridge/client.json` and has two keys: `key`
(must match the daemons) and `machines` (a name-to-URL map).

## Security

**This daemon is remote code execution by design.** An authenticated request
runs `claude` with your credentials, on your machine, inside one of your repos,
with tools enabled and - in the default configuration -
`--dangerously-skip-permissions`. Anyone who can reach the port and knows the
key can read, write, and execute anything reachable from `allowedRoots`.

Rules to follow:

- **Private network only.** Bind to a Tailscale or VPN address. Never bind
  `0.0.0.0`. Never port-forward it, never put it behind a public reverse proxy,
  never expose it with Tailscale Funnel or an equivalent.
- **The shared key is the only authentication.** There are no users, roles, or
  scopes. Every request, including `/health`, must carry `x-bridge-key`;
  everything else gets a 401, compared in constant time. Treat the key like an
  SSH private key: keep it out of shell history and out of any repo. It lives in
  plaintext in `config.json` and `client.json`, so keep those mode 600.
- **Narrow `allowedRoots`.** This is your real blast-radius control. Point it at
  a projects directory, not at your home directory or `/`.
- **Do not "harden" it by deleting the permission flag.** Headless
  `claude -p` will sit waiting forever for a permission prompt that nothing can
  answer, so removing the flag turns every turn into a hang until `maxTurnMs`.
  If you want tighter safety, narrow `allowedRoots`, or replace
  `permissionArgs` with an alternative permission mode you have verified works
  headlessly.
- **Prefer a dedicated tailnet** (or at least a tightly ACL'd one) containing
  only the machines that need the bridge. Anyone else on the network is one
  leaked key away from your shell.

## Known limitations and gotchas

- **Both machines bill the same Claude subscription.** The bridge does not give
  you more quota; it removes the friction that used to keep you from spending
  it. It is easy to double your burn rate without noticing. Route mechanical
  remote work (searches, bulk reads, log grovels, format conversions) to a cheap
  model with `--model`, or set `defaultModel` on the machine that mostly does
  mechanical work.
- **Labels isolate conversation, not Claude's memory tool.** Project memory is
  scoped to the working *directory*, so a turn told to "remember X" writes a
  file that every label in that repo can see. Labels separate context windows,
  not on-disk memory.
- **Turns on the same repo serialize.** The mutex is per repo, across all
  labels, because it protects the git working tree. A queued turn waits.
- **Claude Code must be logged in on each machine, and `claude auth status`
  lies.** It can report `loggedIn: true` from a stale credential record whose
  token is dead. The only trustworthy check is running a real turn:

  ```sh
  claude -p "say OK"
  ```

- **The claude npm package migrated to a native binary.** Recent versions move
  the executable to `~/.local/bin` and leave the npm package as a thin wrapper
  with no `cli.js`. That migration can happen underneath a running daemon, so
  the daemon probes the native path first. If it still cannot find claude, pin
  `claudePath`.
- **A turn is killed at `maxTurnMs`** and returns an error with a tail of
  stderr. Long jobs need a raised `maxTurnMs` on the *remote* daemon, not just
  a longer client `--timeout`.
- **Changing branches starts a new session** for that repo and label, by
  design. See Sessions above.

More failure modes and fixes: [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). The short version: zero npm
dependencies, ASCII only, Node 18 or newer, and `node --check` must pass on
every changed file.

## License

MIT. See [LICENSE](LICENSE).
