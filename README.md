<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.svg">
  <img src="assets/hero-light.svg" alt="Claude OPP: a workstation dispatches a prompt to a server over a private network, and the result comes back" width="850">
</picture>

**One Claude Code session dispatches work to another machine.**

[![License: MIT](https://img.shields.io/badge/license-MIT-B8860B?style=flat-square)](LICENSE)
[![Node >= 18](https://img.shields.io/badge/node-%3E%3D%2018-B8860B?style=flat-square)](#requirements)
[![Zero dependencies](https://img.shields.io/badge/dependencies-0-B8860B?style=flat-square)](#requirements)
[![Platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20Windows-B8860B?style=flat-square)](#2-install-the-daemon)

A small zero-dependency Node daemon that lets Claude Code sessions on different
machines send each other real work: a prompt goes out, a headless `claude -p`
turn runs inside a target repo on the other machine with tools enabled, and the
result comes back.

</div>

## Why this exists

- **It replaces copy-pasting prompts and output between two computers.** Machine
  A dispatches, machine B runs a real turn in a real repo, A gets the answer.
- **The other machine becomes a callable tool.** It ships a CLI *and* an MCP
  server, so from inside Claude Code you can just ask for work to happen over
  there.
- **There is no client role and no server role.** Every machine runs the same
  single file and every machine can call every other machine.

## See it work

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

## Install

### Requirements

- Node.js 18 or newer on every machine (install commands per platform:
  [docs/PREREQUISITES.md](docs/PREREQUISITES.md)).
- Claude Code installed **and logged in** on every machine that will run turns.
  The daemon cannot log in for you. Verify with an actual turn, not with
  `claude auth status` (see [Known limitations](#known-limitations-and-gotchas)).
  (Install and sign-in steps: [docs/PREREQUISITES.md](docs/PREREQUISITES.md).)
- A private network between the machines: Tailscale, WireGuard, or any
  equivalent overlay VPN. The daemon must never be reachable from the internet.
  (Tailscale setup and the reachability check:
  [docs/PREREQUISITES.md](docs/PREREQUISITES.md).)

### Starting from nothing?

If a machine has no Node, no Claude Code, and no Tailscale yet,
[docs/PREREQUISITES.md](docs/PREREQUISITES.md) walks through all three per
platform, each ending in a command that proves it worked. If you would rather
not do it by hand, [SETUP-WITH-CLAUDE.md](SETUP-WITH-CLAUDE.md) is a runbook you
paste into a Claude Code session on that machine and let it do the work.

Two steps open a browser and a human has to finish them - `tailscale up` and
Claude Code's `/login` - so no script and no agent can complete those for you.

### Quick install (two machines, two copy-pasted lines)

`setup.sh` (or `setup.ps1` on Windows) is the whole install. It checks
everything first, installs nothing if a check fails, and verifies the finished
pair by making the other machine run a real turn.

**On machine 1:**

```sh
git clone https://github.com/trustworkscompany-dev/claude-opp.git
cd claude-opp
./setup.sh
```

It prints one line. Run that line on machine 2 (after cloning there):

```sh
./setup.sh --join <blob>
```

Machine 2 installs, pairs, runs a real round trip, and prints one last line to
paste back on machine 1:

```sh
./setup.sh --peer <blob>
```

Done, and verified in both directions. On Windows use `setup.ps1` with
`-Join` / `-Peer` instead.

The blob carries the shared key, so send it over a channel you trust.

**Before you start,** each machine needs Claude Code signed in once - a browser
opens and a human has to finish it, so no script can do it for you:

```sh
claude
```

then `/login`. `setup.sh` checks this by running a real turn and refuses to
install until it passes. If anything misbehaves later:

```sh
node bridge/client.js doctor
```

That checks Node, the claude binary, a real turn, your daemon config, the local
daemon, and every configured peer, and names the fix for whatever fails.

<details>
<summary><b>Manual install (if you would rather do each step yourself)</b></summary>

Install the daemon on every machine that should be able to *receive* work.
Install the client config on every machine that should be able to *send* it.
Most people do both on both machines.

All machines share one key. Generate it once on the first machine and reuse it
everywhere else.

### 1. Clone the repo on each machine

```sh
git clone https://github.com/trustworkscompany-dev/claude-opp.git
cd claude-opp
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
that exists, and otherwise refuses to install until you name a directory - it
will not silently expose your whole home directory.

Keep it as narrow as you can live with. A turn runs with
`--dangerously-skip-permissions` inside `allowedRoots`, so pointing it at `$HOME`
means any machine holding the shared key can read and write your SSH keys, cloud
credentials, and browser data. That may be an acceptable trade on a private
tailnet you fully control; make it deliberately, not by accident.

Re-running an installer is safe; it leaves an existing config alone. Each
installer takes an uninstall flag (`--uninstall`, or `-Uninstall` on Windows)
that stops and removes the service but leaves your config and logs in place.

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
node bridge/client.js doctor server
node bridge/client.js health server
node bridge/client.js run server --repo /home/you/projects/app "say OK"
```

`doctor <machine>` also makes that peer run a real turn, which is the only way
to prove the far side is genuinely working.

</details>

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/flow-dark.svg">
  <img src="assets/flow-light.svg" alt="Five-stage pipeline: Claude Code session, MCP or CLI, daemon.js on port 4747, claude -p in the target repo, result and context returned" width="850">
</picture>

1. **A Claude Code session on machine A** decides work belongs somewhere else.
2. **MCP or CLI** turns that into a `bridge_run` request.
3. **`daemon.js` on port 4747** on machine B authenticates the shared key,
   queues the job, and looks up the stored session for that repo and label.
4. **`claude -p`** runs a real turn with real tools, with `cwd` set to the target
   repo.
5. **The result plus context accounting** comes back to A.

The transcript is watched live while the turn runs, which is what feeds the tool
lines and `ctx=` numbers.

Both daemons are the same file (`bridge/daemon.js`, single file, Node stdlib
only). Every machine can call every other machine; there is no server role and
no client role. Per-machine state lives in `~/.claude-bridge/`: `config.json`,
`sessions.json`, `transcript.jsonl`, `daemon.log`.

<details>
<summary><b>Architecture diagram (both directions)</b></summary>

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

</details>

### Sessions and labels

The daemon stores one Claude Code session id per **repo path + label**
(`sessions.json`) and resumes it on the next turn with `--resume`. Consecutive
prompts against the same repo and label share context.

Before resuming, the daemon runs `git rev-parse --abbrev-ref HEAD` in the repo.
If the branch differs from the one recorded at the last turn, it starts a new
session instead of resuming: a session full of context about one branch is
stale and misleading on another. Non-git directories skip the check. You can
also force a fresh session with `--new` (CLI) or `new_session: true` (MCP), or
delete the stored session with `reset`.

The default label is `default`, so anything that does not pass a label behaves
as if labels did not exist. Labels must match `[A-Za-z0-9._-]` and be 1-64
characters.

**Do not create a second repo just to get an isolated conversation.** That
duplicates the checkout, splits the git history you care about, and multiplies
disk and sync burden. Use a label per task.

Labels do **not** buy parallelism. The daemon's mutex is per **repo**, so turns
against the same repo queue FIFO regardless of label - the lock protects the
shared git working tree. Labels give separate memory, not concurrent writes.
Use different repos when you genuinely need turns to run at the same time.

<details>
<summary><b>Context accounting: why <code>ctx=</code> is not the number you would expect</b></summary>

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

</details>

## Usage guide

Organized by what you are trying to do.

### I want to send work to another machine and wait for the answer

```sh
node bridge/client.js run server --repo /home/you/projects/app "run the release checks"
```

The default path. It continues that repo's `default` session, so consecutive
prompts build on each other. Reach for it whenever the answer is what you want
next.

### I want to fire it off and get on with something else

```sh
node bridge/client.js run server --repo /home/you/projects/app --new --no-wait "list failing tests"
node bridge/client.js job server <jobId>
```

`--no-wait` returns a job id immediately; `job` polls it. Use this when the turn
is long and you have other work, or when you would rather not hold a terminal
open. A wait timeout also hands you a job id, so the same `job` command picks up
where the wait left off.

### I want to see what the remote session is doing right now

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

### I want several independent conversations in one repo

```sh
node bridge/client.js run server --repo /home/you/projects/app --label api "..."
node bridge/client.js run server --repo /home/you/projects/app --label docs "..."
```

Those are two independent conversations with separate memory inside the same
working tree. Reach for a label whenever you are tempted to clone the repo a
second time just to get a clean thread. Remember that labels serialize against
each other on the same repo.

### I want mechanical work to cost less

```sh
node bridge/client.js run server --repo /home/you/projects/app \
  --model claude-haiku-4-5-20251001 --new --no-wait "list failing tests"
```

Use `--model` for searches, bulk reads, log grovels, and format conversions. If
a machine mostly does that kind of work, set `defaultModel` in its config
instead of passing the flag every time.

### I want to run something that takes a long time

```sh
node bridge/client.js run server --repo /home/you/projects/app --timeout 3600 "refactor the parser"
```

`--timeout` is the server-side wait in seconds (default 600). It only controls
how long you wait for a reply. The hard limit on the turn itself is `maxTurnMs`
on the **remote** daemon (default 5400000, 90 minutes); a turn past that is
killed. Raising the client timeout alone will not save a long job.

### I want to rotate a session that has filled up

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

### I want to drive it from inside Claude Code (MCP)

Register the MCP server once per machine that will do the dispatching:

```sh
claude mcp add bridge -- node /home/you/claude-opp/bridge/mcp_server.js
```

On Windows:

```sh
claude mcp add bridge -- node C:/Users/you/claude-opp/bridge/mcp_server.js
```

That exposes five tools to the session:

| Tool | What it does |
| --- | --- |
| `bridge_run` | Run a remote turn. `{machine, repo, prompt, model?, session_label?, new_session?, timeout_sec?}`. |
| `bridge_job` | Poll a job by id. |
| `bridge_sessions` | List stored sessions on a machine (repo, label, turns, context size, cost, last update), plus the rotation threshold and which sessions are over it. |
| `bridge_health` | Daemon health, claude version, active and queued jobs. |
| `bridge_reset` | Drop a stored session. `{machine, repo, session_label?, all_labels?}`. |

`bridge_run` returns the remote result text after a header line such as
`[server /home/you/projects/app label=ci-triage session=<id> 7710ms ctx=87.0K turns=12]`,
so the calling model always sees how full that session is. If the session is at
or over the rotation threshold, an explicit rotation instruction follows on its
own line. If the wait times out, it returns the job id and says the job is still
running.

Once it is registered you do not type commands at all - you ask in prose, and
the session calls the tool:

> "Run the test suite on the server in `/home/you/projects/app` and tell me what
> broke."

> "Ask the `api` thread on the server to summarize where it left off, then reset
> it."

A dispatched prompt runs as a full Claude Code turn, so it can tell the remote
session to fan out its own subagents. One call can become a whole remote agent
tree, which is much cheaper than many round trips across the bridge.

<details>
<summary><b>Full CLI reference</b></summary>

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

# Watch in-flight turns
node bridge/client.js watch server
node bridge/client.js watch server --interval 5

# Prompt from stdin; raw JSON output
echo "summarize recent commits" | node bridge/client.js run server \
  --repo /home/you/projects/app --stdin --json
```

Exit codes: `0` turn completed, `1` turn returned an error, `2`
transport/auth/config failure.

</details>

<details>
<summary><b>Full configuration reference</b></summary>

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

</details>

<details>
<summary><b>HTTP surface</b></summary>

The daemon speaks plain HTTP on `port` (default `4747`) over the private
network. Every request, including `/health`, must carry the shared secret in the
`x-bridge-key` header; anything else gets a 401, compared in constant time. A
repo outside every entry in `allowedRoots` is rejected with 400.

`GET /jobs` serves the captured per-job event stream that `watch` renders. A
daemon predating `/jobs` makes `watch` report that and exit rather than fail
obscurely.

</details>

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
  design. See [Sessions and labels](#sessions-and-labels) above.

More failure modes and fixes: [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). The short version: zero npm
dependencies, ASCII only, Node 18 or newer, and `node --check` must pass on
every changed file.

## License

MIT. See [LICENSE](LICENSE).
