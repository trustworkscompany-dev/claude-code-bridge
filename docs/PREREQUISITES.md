# Prerequisites

Everything Claude OPP needs, per platform, with a verification command for each
step and the exact output that means it worked.

Three things must be true on **each** machine:

1. Node.js 18 or newer.
2. Claude Code installed **and signed in**.
3. A private network address the other machine can reach (Tailscale is the easy
   path).

There are exactly two steps in this document that a script or an AI agent
**cannot** do for you, because both open a browser and need a person:

- **HUMAN STEP: Tailscale sign-in** (`tailscale up`) - see
  [3. Tailscale](#3-tailscale-or-any-private-network).
- **HUMAN STEP: Claude Code sign-in** (`/login`) - see
  [2. Claude Code](#2-claude-code).

Both are marked inline below with a bold `HUMAN STEP:` prefix.

> Want an agent to do the rest for you? See
> [SETUP-WITH-CLAUDE.md](../SETUP-WITH-CLAUDE.md).

---

## 1. Node.js 18 or newer

### macOS

```sh
brew install node
```

No Homebrew? Either install Homebrew (https://brew.sh) or use the official
installer from https://nodejs.org, or use nvm:

```sh
nvm install 20
```

### Linux (Debian / Ubuntu)

The distro package is frequently far older than 18. Check what you would get
before you install it:

```sh
apt-cache policy nodejs
```

If that is below 18, use NodeSource or nvm instead of `apt install nodejs`:

```sh
# NodeSource (adds their apt repo, then installs Node 20)
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
```

or, with no root at all, nvm - take the current install command from
https://github.com/nvm-sh/nvm (the URL pins a version tag that moves, so copy
it from their README rather than from here), then:

```sh
# open a new shell after installing nvm, then:
nvm install 20
```

Both of those pipe a remote script into a shell. See
[About `curl ... | sh`](#about-curl--sh) below.

Fedora / RHEL:

```sh
sudo dnf install nodejs
```

Check the version afterwards; if it is below 18, use NodeSource or nvm.

### Windows

```powershell
winget install OpenJS.NodeJS.LTS
```

Then **open a new PowerShell window** so `PATH` is refreshed.

### Verify (all platforms)

```sh
node -v
```

Success looks like a version whose major number is 18 or higher:

```
v20.11.1
```

`v16.x` or "command not found" is a failure. If you just installed Node, open a
new terminal before re-testing - `PATH` is only read at shell start.

---

## 2. Claude Code

### Install (all platforms)

```sh
npm install -g @anthropic-ai/claude-code
```

Anthropic also ships a native installer; either is fine. Recent versions place
the real executable in `~/.local/bin` and leave the npm package as a thin
wrapper - that is expected, and the bridge probes the native path first.

### Verify the binary

```sh
claude --version
```

Success is any version string, for example:

```
2.0.13 (Claude Code)
```

### Sign in

> **HUMAN STEP: Claude Code sign-in.** This opens a browser and requires a
> person. No script and no AI agent can complete it. If you are following this
> with an agent, the agent must stop here, tell you to do it, and wait.

```sh
claude
```

then, at the prompt inside the session:

```
/login
```

A browser opens. Finish the sign-in there, then leave the `claude` session
(`/exit` or Ctrl-D).

### Verify the sign-in - the only check that can be trusted

```sh
claude -p "say OK"
```

Success is a short reply on stdout, typically:

```
OK
```

and an exit code of 0 (`echo $?`).

> **Do not use `claude auth status` to verify this.** It has been observed
> reporting a stale "logged in" while every real turn failed with an expired
> OAuth token. A machine can pass `claude auth status` and still be unable to
> run a single turn. Only a real turn proves it. `setup.sh` checks this the
> same way, by running an actual turn, and refuses to install if it fails.

If `claude -p "say OK"` hangs rather than failing, it is usually waiting on a
first-run prompt or a proxy. Run `claude` interactively once and see what it is
asking for.

---

## 3. Tailscale (or any private network)

The daemon must be reachable by the other machine and **not** by the internet.
What is actually required is a private IP address the other machine can reach.
Tailscale is not a hard dependency - WireGuard, ZeroTier, or two machines on the
same trusted LAN all work; you then set `"bind"` in `~/.claude-bridge/config.json`
to that private IP instead of the default `"TAILSCALE"`. Tailscale is simply the
least painful option, which is why it is the documented path here.

Do **not** open a firewall port, port-forward, or expose the daemon publicly.
The entire security model is "private network only".

### macOS

```sh
brew install --cask tailscale
```

Then launch the Tailscale app once (the Mac App Store build works too). The CLI
lives inside the app bundle:

```
/Applications/Tailscale.app/Contents/MacOS/Tailscale
```

`setup.sh` looks for `tailscale` on `PATH` first and falls back to that bundle
path, so you do not have to symlink it. If you want `tailscale` on your `PATH`
anyway, the app's menu has a "Install CLI" item, or symlink it yourself.

### Linux

Tailscale's own documented install method:

```sh
curl -fsSL https://tailscale.com/install.sh | sh
```

This is the method Tailscale publishes. It also downloads a script from the
internet and executes it with root privileges. If you would rather look first:

```sh
curl -fsSL https://tailscale.com/install.sh -o tailscale-install.sh
less tailscale-install.sh
sh tailscale-install.sh
```

Third-party install URLs (Tailscale's, NodeSource's, nvm's) do change over
time. If one 404s, take the current command from that vendor's own
documentation rather than working around it.

Then bring it up (this needs `sudo`):

```sh
sudo tailscale up
```

### Windows

```powershell
winget install --id tailscale.tailscale
```

Then, in a new PowerShell window:

```powershell
tailscale up
```

### Sign in

> **HUMAN STEP: Tailscale sign-in.** `tailscale up` prints a URL and waits.
> Opening it and approving the machine requires a person with a browser. No
> script and no AI agent can complete it.

`tailscale up` prints something like:

```
To authenticate, visit:

        https://login.tailscale.com/a/0123456789abcdef
```

Open that URL, sign in, approve the machine. The command returns once the
machine is authorized.

**Both machines must be on the same tailnet** - the same Tailscale account (or
a shared node). Two machines signed into two different accounts cannot see each
other no matter what else is correct.

### Verify

```sh
tailscale status
```

Success lists this machine and every other machine on the tailnet.

```sh
tailscale ip -4
```

Success is a single address in the `100.64.0.0/10` range, for example:

```
100.112.90.1
```

On macOS, if `tailscale` is not on your `PATH`:

```sh
/Applications/Tailscale.app/Contents/MacOS/Tailscale ip -4
```

---

## 4. Confirm the two machines can see each other

Do this **before** running `setup.sh`. Pairing fails at the network step
otherwise, and the failure is much harder to read than this one.

On **each** machine:

```sh
tailscale ip -4
```

Write both addresses down. Then, from machine A:

```sh
ping <machine-B-tailscale-ip>
```

Success is replies:

```
64 bytes from 100.x.y.z: icmp_seq=0 ttl=64 time=18.412 ms
```

Then do the same from machine B back to A. Both directions matter: the bridge
verifies itself in both directions.

Use the **IP**, not a MagicDNS name. MagicDNS is a convenience and is irrelevant
here - if the IP works, you are fine; if the name works but the IP does not,
something is wrong with what you typed.

### When the ping fails

Work down this list:

1. **Is Tailscale actually up on both?** `tailscale status` on each. A machine
   that shows as `offline` is not going to answer.
2. **Same tailnet?** Both machines must be listed in the *other* machine's
   `tailscale status` output. If each machine only sees itself, they are signed
   into different accounts. Sign both into the same one.
3. **Did you use the right address?** Re-read `tailscale ip -4` on the target.
   A `100.x` address is a Tailscale address; a `192.168.x` or `10.x` one is your
   LAN, which may or may not be reachable.
4. **ACLs.** If your tailnet has a custom ACL policy, it may be blocking the
   two machines from reaching each other. Default Tailscale ACLs allow it.
5. **Machine asleep.** Laptops that have suspended drop off the tailnet.

Do **not** work around a failed ping by opening a firewall port, forwarding a
port on your router, binding the daemon to `0.0.0.0`, or exposing it with
Tailscale Funnel. This daemon runs code on demand; reachable from the internet
means executable from the internet.

---

## About `curl ... | sh`

Two commands in this document pipe a downloaded script straight into a shell
(Tailscale's Linux installer, and optionally NodeSource or nvm). They are the
methods those projects officially publish, and they also execute code from a
remote server on your machine - as root, in the Tailscale and NodeSource cases.

If you would rather inspect first, the pattern is the same every time:

```sh
curl -fsSL <url> -o install.sh
less install.sh
sh install.sh          # add sudo only where the vendor's own docs use it
```

---

## Next

Once all three prerequisites verify on both machines:

```sh
git clone https://github.com/trustworkscompany-dev/claude-opp.git
cd claude-opp
./setup.sh
```

See the [README](../README.md) for the rest of the pairing flow, or
[SETUP-WITH-CLAUDE.md](../SETUP-WITH-CLAUDE.md) to have Claude Code do it.
