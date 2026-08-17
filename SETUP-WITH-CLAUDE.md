# Set up Claude OPP with Claude Code

This file is a runbook written for an AI agent. If you have Claude Code on a
machine and nothing else - no Tailscale, maybe no Node - paste the prompt block
below into a Claude Code session on that machine. The agent will detect your OS,
check what is already installed, install only what is missing, stop and hand off
to you for the two browser sign-ins it cannot do, verify each step for real, then
clone this repo and run the installer. You do this on machine 1, then again on
machine 2 with the pairing line machine 1 printed.

Prefer to do it by hand? [docs/PREREQUISITES.md](docs/PREREQUISITES.md) has the
same content as a human guide.

---

## The prompt

Copy this whole block into a Claude Code session running **on the machine you
are setting up**.

```
Set up Claude OPP on this machine.

The runbook is SETUP-WITH-CLAUDE.md in https://github.com/trustworkscompany-dev/claude-opp
(also at https://raw.githubusercontent.com/trustworkscompany-dev/claude-opp/main/SETUP-WITH-CLAUDE.md).
Fetch it, read the whole "Runbook" and "Rules for the agent" sections, and
follow them in order.

Two steps in it require me, a human, at a browser: the Tailscale sign-in and
the Claude Code /login. When you reach either one, stop, tell me exactly what
to do, wait for me to say it is done, then verify it yourself. Do not attempt
them, and do not assume they worked.

This is machine 1 of 2.   <-- if this is the second machine, replace this line
                              with: This is machine 2. The pairing line from
                              machine 1 is: <paste the ./setup.sh --join ... line>
```

If the agent cannot reach the network to fetch the file, clone the repo first
(`git clone https://github.com/trustworkscompany-dev/claude-opp.git`) and point
it at the local copy instead.

---

## Runbook

Execute these in order. Do not skip a verification. Do not report success for
anything you have not observed succeed.

> **Two steps in this runbook are marked `HUMAN STEP:` - step 4 (Claude Code
> `/login`) and step 6 (Tailscale sign-in). Both open a browser and require a
> person. At each one you must stop, give the user exact instructions, wait for
> them, and then verify. There are no others, and there is no way around these
> two.**

### 0. Establish the ground truth

Detect the OS and the package managers actually present. Do not guess from the
prompt or from a previous session.

```sh
uname -s          # Darwin = macOS, Linux = Linux
```

On Windows you will be in PowerShell, `uname` will not exist, and you use
`setup.ps1` rather than `setup.sh` throughout.

Then check which package managers exist, and use only ones that are present:

```sh
for p in brew apt-get dnf; do command -v "$p"; done
```

(That loop exits non-zero when any of them is missing, which is expected - read
the printed paths, not the exit code. On Windows check for `winget` with
`Get-Command winget`.)

Record for yourself: platform, package manager, and whether this is machine 1
or machine 2.

### 1. Inventory what is already installed

Run all three. Do not install anything yet.

```sh
node -v
claude --version
tailscale version
```

On macOS, if `tailscale` is not on `PATH`, also try:

```sh
/Applications/Tailscale.app/Contents/MacOS/Tailscale version
```

**Never reinstall something that is already present and adequate.** Node only
needs replacing if it is missing or its major version is below 18.

### 2. Install Node.js if missing or older than 18

Use the command for the platform and package manager you actually detected:

- macOS + brew: `brew install node`
- macOS, no brew: tell the user to install from https://nodejs.org, or install
  nvm and then `nvm install 20`.
- Debian/Ubuntu: check `apt-cache policy nodejs` first. The distro package is
  frequently below 18. If it is, use NodeSource:
  `curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -` then
  `sudo apt-get install -y nodejs`. If the user does not want a root install,
  use nvm instead.
- Fedora/RHEL: `sudo dnf install nodejs`, then check the version.
- Windows: `winget install OpenJS.NodeJS.LTS`.

Verify:

```sh
node -v
```

Pass only if the major version is 18 or higher. A freshly installed Node may not
be on the `PATH` of your current shell; if `node -v` still fails, say so and
tell the user to open a new terminal and start a new session, rather than
hacking `PATH`.

### 3. Install Claude Code if missing

If you are running inside a Claude Code session on this machine, Claude Code is
already installed for this user - do not reinstall it. Otherwise:

```sh
npm install -g @anthropic-ai/claude-code
```

Verify:

```sh
claude --version
```

### 4. HUMAN STEP: Claude Code sign-in

> **This step cannot be done by you.** It opens a browser and needs a person.

First test whether it is already done:

```sh
claude -p "say OK"
```

If that returns a short reply and exit code 0, sign-in is good. Skip to step 5.

If it fails or hangs, **stop and hand off**. Print exactly this to the user and
then wait for their reply - do not continue, do not retry in a loop, do not try
to drive a browser:

> Claude Code is not signed in on this machine (or the saved login expired).
> Please do this yourself, in a terminal:
>
>     claude
>
> then type `/login` at the prompt. A browser will open; finish the sign-in
> there, then leave the session with `/exit`.
>
> Tell me when you are done and I will verify it.

When the user says they are done, verify by running a real turn again:

```sh
claude -p "say OK"
```

> **Verify with `claude -p "say OK"`. Never with `claude auth status`.**
> `claude auth status` has been observed reporting a stale "logged in" while
> every real turn failed with an expired OAuth token. If you trust the status
> command you will confidently declare success on a machine that cannot run a
> single turn. The only proof is a turn that actually completes.

If the turn still fails, report the actual error text to the user and stop. Do
not proceed to install a daemon that cannot run turns.

### 5. Install Tailscale if missing

Tailscale is not strictly required - what the bridge needs is a private IP the
other machine can reach. It is by far the easiest way to get one, so use it
unless the user tells you they already have a private network (WireGuard,
ZeroTier, a trusted LAN), in which case skip to step 7 and use that address.

- macOS + brew: `brew install --cask tailscale`, then tell the user to launch
  the Tailscale app once. The CLI is at
  `/Applications/Tailscale.app/Contents/MacOS/Tailscale`.
- Linux: `curl -fsSL https://tailscale.com/install.sh | sh`
- Windows: `winget install --id tailscale.tailscale`

About the Linux one-liner: it is Tailscale's own documented install method, and
it also downloads a script from the internet and executes it as root. Tell the
user that in one sentence and offer the alternative before you run it:

```sh
curl -fsSL https://tailscale.com/install.sh -o tailscale-install.sh
less tailscale-install.sh
sh tailscale-install.sh
```

Verify:

```sh
tailscale version
```

### 6. HUMAN STEP: Tailscale sign-in

> **This step cannot be done by you.** `tailscale up` prints a URL and waits for
> a person to open it, sign in, and approve the machine.

First check whether the machine is already up:

```sh
tailscale ip -4
```

If that prints a `100.x.y.z` address, this machine is already signed in. Skip to
step 7.

Otherwise **stop and hand off**. `sudo tailscale up` is one of the only two
places in this runbook where root is legitimate. Print this and wait:

> Tailscale needs a browser sign-in that I cannot do. Please run, in a terminal:
>
>     sudo tailscale up          (on Windows: tailscale up)
>
> It will print a URL like https://login.tailscale.com/a/... - open it, sign in,
> and approve this machine. The command returns once it is authorized.
>
> Important: both machines must be signed into the SAME Tailscale account, or
> they cannot see each other.
>
> Tell me when you are done and I will verify it.

When the user says they are done, verify:

```sh
tailscale status
tailscale ip -4
```

Pass only if `tailscale ip -4` prints an address. Report that address to the
user - they will need it on the other machine.

### 7. Verify the two machines can reach each other

Ask the user for the other machine's private IP (from `tailscale ip -4` there).
If this is machine 1 and machine 2 does not exist yet, skip this and come back
to it after machine 2 is set up.

```sh
ping -c 3 <other-machine-ip>      # Windows: ping -n 3 <other-machine-ip>
```

If the ping fails, stop and report it. Check, in order: is Tailscale up on both
(`tailscale status`); does each machine appear in the *other* machine's status
output (if not, they are on different accounts); is the address right.

**Do not** work around a failed ping by opening a firewall port, forwarding a
port, binding the daemon to `0.0.0.0`, or using Tailscale Funnel. Report the
failure instead.

### 8. Clone the repo

Choose a location and confirm it with the user if it is not obvious.

```sh
git clone https://github.com/trustworkscompany-dev/claude-opp.git
cd claude-opp
```

### 9. Choose `--root` before you run anything

`--root <dir>` (`-RepoRoot <dir>` on Windows) is the directory remote turns are
allowed to touch. Everything inside it can be read, written, and executed by
any machine holding the shared key, with permission prompts disabled.

Default is `$HOME/projects` (`%USERPROFILE%\projects` on Windows). Pick the
narrowest directory the user can live with. **Never `$HOME`, never `/`.** If the
user has no obvious projects directory, ask them which directory to use rather
than defaulting to something broad.

### 10. Run setup

**Machine 1:**

```sh
./setup.sh --root <dir>
```

On Windows:

```powershell
.\setup.ps1 -RepoRoot <dir>
```

`setup.sh` runs its own preflight first (platform, node, curl, claude binary, a
real `claude -p "say OK"` turn, and a private-network IP). It installs nothing
if a check fails and prints the exact fix. If it fails here, read its output and
report it - do not improvise around it.

It ends by printing a line of the form:

```
./setup.sh --join <blob>
```

Hand that line to the user and tell them:

- It goes on the **other** machine, run from inside a clone of this repo.
- The blob **contains the shared key**. Anyone who has it plus network access
  can execute code on this machine. Send it over a channel they trust - not a
  public chat, not a pull request, not a commit.

Then stop and wait, unless the user has already given you the other machine's
role.

**Machine 2** (the user gave you the `--join` line from machine 1):

```sh
./setup.sh --join <blob>
```

On Windows: `.\setup.ps1 -Join <blob>`.

This installs, pairs, makes machine 1 run a real test turn, and prints one last
line:

```
./setup.sh --peer <blob>
```

Give that to the user and tell them it goes back on **machine 1**, and that it
only records this machine there and verifies both directions - it installs
nothing.

**Back on machine 1**, when the user pastes that line in:

```sh
./setup.sh --peer <blob>
```

Available flags on `setup.sh`, for reference (from `./setup.sh --help`):
`--join <blob>`, `--peer <blob>`, `--root <dir>`, `--key <hex>`,
`--name <name>`, `--uninstall`, `--help`. The Windows equivalents are `-Join`,
`-Peer`, `-RepoRoot`, `-Key`, `-Name`, `-Uninstall`, `-Help`.

### 11. Final check

From the repo directory:

```sh
node bridge/client.js doctor
```

That checks Node, the claude binary, a real turn, the daemon config, the local
daemon, and every configured peer, and names a fix for whatever fails. It exits
1 if anything failed.

Once the other machine exists, also run it against that peer by name - which
makes the peer run a real turn, the only way to prove the far side works:

```sh
node bridge/client.js doctor <other-machine-name>
```

The machine name is what `setup.sh` recorded, by default the other machine's
short hostname. Read the exact names out of the `machines` map in
`~/.claude-bridge/client.json` (`%USERPROFILE%\.claude-bridge\client.json`)
rather than guessing - but do not print that file's contents, it also holds the
shared key. `node bridge/client.js sessions <name>` and
`node bridge/client.js health <name>` are the other quick checks.

Report the doctor output to the user verbatim for anything that is not a PASS.
If everything passes, say so, and tell them a first real dispatch looks like:

```sh
node bridge/client.js run <other-machine-name> --repo <dir under their root> "say OK"
```

---

## Rules for the agent

- **The two human steps are non-negotiable.** Tailscale sign-in and Claude Code
  `/login` both require a browser and a person. Stop, give exact instructions,
  wait, then verify. Never attempt them, never claim they succeeded because
  they probably did.
- **Verify Claude Code with `claude -p "say OK"`, never with
  `claude auth status`.** The status command has been observed reporting a
  stale "logged in" against credentials that failed every real turn.
- **Do not run anything as root or Administrator unless the documented command
  requires it.** In this runbook that is only the Linux Tailscale install and
  `sudo tailscale up` (and a NodeSource install, if the user chooses it over
  nvm). The bridge daemon itself installs and runs as the normal user.
- **Never disable a firewall, port-forward, bind `0.0.0.0`, or use Tailscale
  Funnel.** The security model is "private network only" and there is no
  fallback. If the network does not work, report it.
- **Keep the key and the pairing blob private.** The blob carries the shared
  key. Do not paste it into a commit, an issue, a public chat, or a log you will
  share. Do not echo `~/.claude-bridge/config.json` or `client.json` into output
  you are going to hand around.
- **Choose a narrow `--root`.** Remote turns run inside it with permission
  prompts disabled. `$HOME` means any machine with the key can read the user's
  SSH keys, cloud credentials, and browser data. Never `$HOME`, never `/`.
- **If a step fails, stop and report the real error.** Do not improvise a
  workaround around a security control, do not retry the same failing command in
  a loop, and do not move on to the next step hoping it resolves itself.
- **Do not report success you did not observe.** Every step above has a
  verification command. Run it. If you did not run it, say you did not.
