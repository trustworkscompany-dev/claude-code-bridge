#!/usr/bin/env node
"use strict";
// client.js -- command-line front end for Claude OPP.
//
// Talks to a Claude OPP daemon running on another machine over the private
// network, using the shared key and machine list in ~/.claude-bridge/client.json.
// <machine> is always a name from that file, not a hostname.
// Exit codes: 0 done, 1 error, 2 transport/auth/config failure.
// See the README for setup and the HTTP API.

const common = require("./common.js");

const USAGE = [
  "claude-bridge client",
  "",
  "Usage:",
  "  node client.js run <machine> --repo <path> [--label name] [--model m] [--new] [--no-wait] [--timeout sec] [--stdin] [--json] <prompt...>",
  "  node client.js job <machine> <jobId> [--json]",
  "  node client.js sessions <machine> [--json]",
  "  node client.js health <machine> [--json]",
  "  node client.js reset <machine> --repo <path> [--label name | --all-labels] [--json]",
  "  node client.js watch <machine> [--interval sec]",
  "  node client.js doctor [machine] [--repo <path on that machine>]",
  "  node client.js pair <name> --url <url> --key <key> [--no-verify] [--force] [--repo <path>]",
  "",
  "doctor diagnoses this machine end to end (node, claude login, daemon config,",
  "local daemon, every configured peer) and is the first thing to run when",
  "something does not work. pair writes or merges a peer into your client.json",
  "and then verifies it with a real turn.",
  "",
  "<machine> is a name from the \"machines\" map in your client.json",
  "(~/.claude-bridge/client.json), e.g. \"workstation\" or \"server\".",
  "",
  "Flags:",
  "  --repo <path>    absolute repo path on the remote machine",
  "  --label <name>   session label within the repo (default: \"default\").",
  "                   One repo can host many independent conversations; give each",
  "                   task its own label instead of creating another repo.",
  "  --all-labels     (reset only) drop every labelled session for the repo",
  "  --model <m>      model override for the turn",
  "  --new            force a fresh session (default: continue)",
  "  --no-wait        do not wait; returns a jobId immediately",
  "  --timeout <sec>  server-side wait timeout in seconds (default 600)",
  "  --stdin          read the prompt from stdin instead of argv",
  "  --json           print the raw JSON response",
  "  --interval <sec> (watch only) refresh interval in seconds (default 2)",
  "  --url <url>      (pair only) base URL of the peer daemon, http://<ip>:4747",
  "  --key <key>      (pair only) the shared secret both daemons use",
  "  --no-verify      (pair only) write client.json without verifying the peer",
  "  --force          (pair only) overwrite an existing entry with the same name",
].join("\n");

function fail(msg, code) {
  process.stderr.write("error: " + msg + "\n");
  process.exit(code);
}

function parseArgs(argv) {
  const out = { flags: {}, positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo" || a === "--model" || a === "--timeout" || a === "--label" ||
        a === "--interval") {
      const v = argv[++i];
      if (v === undefined) fail("flag " + a + " requires a value", 2);
      out.flags[a.slice(2)] = v;
    } else if (a === "--new" || a === "--no-wait" || a === "--stdin" || a === "--json" ||
               a === "--all-labels") {
      out.flags[a.slice(2)] = true;
    } else if (a === "--help" || a === "-h") {
      process.stdout.write(USAGE + "\n");
      process.exit(0);
    } else if (a.startsWith("--")) {
      fail("unknown flag " + a + "\n\n" + USAGE, 2);
    } else {
      out.positional.push(a);
    }
  }
  return out;
}

function readStdin() {
  return new Promise(function (resolve, reject) {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", function (c) { data += c; });
    process.stdin.on("end", function () { resolve(data); });
    process.stdin.on("error", reject);
  });
}

function dim(s) {
  if (process.stdout.isTTY) return "\x1b[2m" + s + "\x1b[0m";
  return s;
}

// Footer describing session accounting, e.g. [label=harvest turns=12 ctx=87.0K cost=$0.42].
// Returns "" when the daemon sent no v2 accounting fields (v1 daemon).
function accountingFooter(body) {
  const parts = [];
  if (body.label) parts.push("label=" + body.label);
  if (typeof body.turns === "number") parts.push("turns=" + body.turns);
  if (typeof body.contextTokens === "number") parts.push("ctx=" + common.fmtTokens(body.contextTokens));
  if (typeof body.cumulativeCostUsd === "number") parts.push("cost=" + common.fmtCost(body.cumulativeCostUsd));
  return parts.length ? "[" + parts.join(" ") + "]" : "";
}

function rotateLine(body) {
  if (!body.rotateSuggested) return "";
  const ctx = common.fmtTokens(body.contextTokens);
  const threshold = typeof body.rotateWarnTokens === "number"
    ? common.fmtTokens(body.rotateWarnTokens)
    : common.fmtTokens(common.DEFAULT_ROTATE_WARN_TOKENS);
  return "ROTATE: this session is at " + ctx + " context tokens (threshold " + threshold +
    "). Start a fresh one with --new, ideally after writing a handoff doc.";
}

function printTurnResult(machineName, body, asJson) {
  if (asJson) {
    process.stdout.write(JSON.stringify(body, null, 2) + "\n");
  } else {
    const header = "[" + machineName +
      (body.repo ? " " + body.repo : "") +
      (body.label ? " label=" + body.label : "") +
      " " + (body.sessionId || "?") +
      " " + (typeof body.durMs === "number" ? body.durMs + "ms" : "?") + "]";
    process.stdout.write(dim(header) + "\n");
    if (body.status === "error") {
      process.stdout.write((body.errorText || body.text || "turn failed") + "\n");
    } else {
      process.stdout.write((body.text !== undefined ? body.text : "") + "\n");
    }
    const footer = accountingFooter(body);
    if (footer) process.stdout.write(dim(footer) + "\n");
    const rotate = rotateLine(body);
    if (rotate) process.stdout.write("\n" + rotate + "\n");
  }
  process.exit(body.status === "done" && !body.isError ? 0 : 1);
}

function printStillRunning(machineName, body, asJson) {
  if (asJson) {
    process.stdout.write(JSON.stringify(body, null, 2) + "\n");
  } else {
    process.stdout.write(
      "still " + (body.status || "running") + ", jobId: " + body.jobId + "\n" +
      "poll with: node " + __filename + " job " + machineName + " " + body.jobId + "\n"
    );
  }
  process.exit(0);
}

// ---------------------------------------------------------------------------
// watch: live view of what a machine is doing, refreshed in place.
// ---------------------------------------------------------------------------

function fmtElapsed(ms) {
  const s = Math.max(0, Math.round(num(ms) / 1000));
  if (s < 60) return s + "s";
  const m = Math.floor(s / 60);
  if (m < 60) return m + "m" + String(s % 60).padStart(2, "0") + "s";
  return Math.floor(m / 60) + "h" + String(m % 60).padStart(2, "0") + "m";
}

function num(v) { return typeof v === "number" && isFinite(v) ? v : 0; }

function renderWatch(body, machineName, tick) {
  const spin = "|/-\\"[tick % 4];
  const lines = [];
  const jobs = Array.isArray(body.jobs) ? body.jobs : [];
  const live = jobs.filter(function (j) { return j.status === "running" || j.status === "queued"; });
  const recent = jobs.filter(function (j) { return j.status !== "running" && j.status !== "queued"; }).slice(0, 5);

  lines.push(spin + " " + machineName + " (" + (body.machine || "?") + ")   active: " +
    num(body.activeJobs) + "   queued: " + num(body.queuedJobs));
  lines.push("");

  if (live.length === 0) {
    lines.push("  idle - no turns in flight");
  } else {
    for (const j of live) {
      const ctx = j.contextTokens ? "  ctx " + common.fmtTokens(j.contextTokens) : "";
      lines.push("  [" + j.status.toUpperCase() + "] " + (j.label || "default") +
        "  " + fmtElapsed(j.elapsedMs) + "  tools:" + num(j.toolCalls) + ctx);
      lines.push("    repo: " + (j.repo || "?"));
      lines.push("    task: " + (j.promptHead || "").replace(/\s+/g, " "));
      const evs = Array.isArray(j.events) ? j.events.slice(-8) : [];
      if (evs.length === 0) {
        lines.push("      (starting up...)");
      } else {
        for (const e of evs) lines.push("      . " + e.text);
      }
      lines.push("");
    }
  }

  if (recent.length) {
    lines.push("  recent:");
    for (const j of recent) {
      lines.push("    " + (j.status === "done" ? "ok  " : "ERR ") + (j.label || "default") +
        "  " + fmtElapsed(j.durMs) + "  tools:" + num(j.toolCalls));
    }
  }
  lines.push("");
  lines.push("  ctrl-c to stop watching (this does NOT stop the remote turns)");
  return lines.join("\n");
}

async function runWatch(cfg, baseUrl, machineName, parsed) {
  const everyMs = parsed.flags.interval ? Math.max(1000, Number(parsed.flags.interval) * 1000) : 2000;
  let tick = 0;
  let stop = false;
  process.on("SIGINT", function () { stop = true; });

  for (;;) {
    if (stop) break;
    let body;
    try {
      const res = await common.bridgeRequest(cfg, baseUrl, "GET", "/jobs", undefined, 15000);
      if (res.status === 404) {
        process.stdout.write("This daemon has no /jobs endpoint - upgrade it to use watch.\n");
        return;
      }
      body = res.body;
    } catch (e) {
      body = null;
    }
    const text = body
      ? renderWatch(body, machineName, tick)
      : "  cannot reach " + machineName + " - retrying...";
    // Clear screen and redraw in place.
    process.stdout.write("\x1b[2J\x1b[H" + text + "\n");
    tick++;
    await new Promise(function (r) { setTimeout(r, everyMs); });
  }
  process.stdout.write("\nstopped watching\n");
}

// ---------------------------------------------------------------------------
// doctor: diagnose this machine and its peers.
// pair:   write/merge a peer into client.json and verify it for real.
//
// Both are additive. They parse their own arguments and never touch the code
// path used by run/job/sessions/health/reset/watch.
// ---------------------------------------------------------------------------

const DOCTOR_USAGE = [
  "Usage: node client.js doctor [machine] [--repo <path on that machine>] [--timeout <sec>]",
  "",
  "Runs every check that has to be true for the bridge to work, prints",
  "PASS/WARN/FAIL with a fix for each failure, and exits 1 if anything FAILed.",
  "Give a machine name to also make that peer run a real turn.",
].join("\n");

const PAIR_USAGE = [
  "Usage: node client.js pair <name> --url <url> --key <key> [--no-verify] [--force] [--repo <path>]",
  "",
  "Adds (or updates) one peer in your client.json, then verifies it: /health,",
  "then a real turn on that peer. Existing entries are preserved; an existing",
  "entry with the same name is only replaced with --force, and a key that",
  "disagrees with the one already in client.json is refused outright.",
].join("\n");

function parseSubArgs(argv, valueFlags, boolFlags, usage) {
  const out = { flags: {}, positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      process.stdout.write(usage + "\n");
      process.exit(0);
    } else if (valueFlags.indexOf(a) !== -1) {
      const v = argv[++i];
      if (v === undefined) fail("flag " + a + " requires a value", 2);
      out.flags[a.slice(2)] = v;
    } else if (boolFlags.indexOf(a) !== -1) {
      out.flags[a.slice(2)] = true;
    } else if (a.startsWith("--")) {
      fail("unknown flag " + a + "\n\n" + usage, 2);
    } else {
      out.positional.push(a);
    }
  }
  return out;
}

function makeChecks() {
  const rows = [];
  return {
    rows: rows,
    add: function (status, name, detail, fix) {
      rows.push({ status: status, name: name, detail: detail || "", fix: fix || "" });
    },
  };
}

function printChecks(rows) {
  let w = 0;
  for (const r of rows) if (r.name.length > w) w = r.name.length;
  for (const r of rows) {
    let line = r.status + "  " + r.name;
    while (line.length < r.status.length + 2 + w) line += " ";
    if (r.detail) line += "   " + r.detail;
    process.stdout.write(line + "\n");
    if (r.fix) {
      const parts = String(r.fix).split("\n");
      for (let i = 0; i < parts.length; i++) {
        process.stdout.write((i === 0 ? "      fix: " : "           ") + parts[i] + "\n");
      }
    }
  }
}

// Turn a health/round-trip failure into the RIGHT sentence. These three modes
// have three different causes and three different fixes, so never blur them.
function healthFixFor(state, label) {
  if (state === "unreachable") {
    return "nothing is listening, or the private network is down. Check that the daemon " +
      "is running on " + label + " (launchd/systemd/schtasks), that its bind address matches " +
      "the URL above, and that Tailscale is up on both machines.";
  }
  if (state === "unauthorized") {
    return "the daemon is up and reachable, so this is purely a key mismatch: the \"key\" in " +
      "your client.json is not the key in that machine's config.json. Copy one to the other " +
      "and restart that daemon.";
  }
  return "the daemon answered but not with a healthy 200; read the detail above and check " +
    "the daemon log on " + label + ".";
}

function roundTripFixFor(state, label) {
  if (state === "unreachable") return healthFixFor("unreachable", label);
  if (state === "unauthorized") return healthFixFor("unauthorized", label);
  if (state === "timeout" || state === "turnFailed" || state === "wrongText") {
    return "the daemon on " + label + " is reachable and the key is right, so the failure is " +
      "on that machine's Claude: it is most likely not logged in there. On " + label + " run " +
      "`claude`, then `/login` (a browser opens; a human must finish it). " +
      "`claude auth status` on that machine can report a stale \"logged in\" and cannot be " +
      "trusted -- only a real turn proves it. Also check `claudePath` in its config.json " +
      "still exists on disk.";
  }
  return "check the detail above and the daemon log on " + label + ".";
}

async function cmdDoctor(argv) {
  const parsed = parseSubArgs(argv, ["--repo", "--timeout"], [], DOCTOR_USAGE);
  const target = parsed.positional.shift();
  if (parsed.positional.length) {
    fail("doctor takes at most one machine name\n\n" + DOCTOR_USAGE, 2);
  }
  const timeoutSec = parsed.flags.timeout !== undefined ? Number(parsed.flags.timeout) : null;
  if (timeoutSec !== null && (!isFinite(timeoutSec) || timeoutSec <= 0)) {
    fail("--timeout must be a positive number of seconds", 2);
  }
  const turnMs = timeoutSec !== null ? Math.round(timeoutSec * 1000) : common.CLAUDE_TURN_TIMEOUT_MS;

  const checks = makeChecks();
  process.stdout.write("Claude OPP doctor\n");
  process.stdout.write("  daemon config: " + common.daemonConfigPath() + "\n");
  process.stdout.write("  client config: " + common.clientConfigPath() + "\n");
  process.stdout.write("\n");

  // 1. node
  const nodeMajor = Number(String(process.versions.node).split(".")[0]);
  if (isFinite(nodeMajor) && nodeMajor >= 18) {
    checks.add("PASS", "node version", "v" + process.versions.node + " (>= 18)");
  } else {
    checks.add("FAIL", "node version", "v" + process.versions.node,
      "the bridge needs node >= 18 for global fetch. Install a newer node and re-run the installer " +
      "so the daemon service picks up the new path.");
  }

  // 2. claude on PATH
  const claudeBin = common.whichClaude();
  if (claudeBin) {
    checks.add("PASS", "claude on PATH", claudeBin);
  } else {
    checks.add("FAIL", "claude on PATH", "not found",
      "install Claude Code and make sure `claude` resolves in this shell.");
  }

  // 3. the ONLY trustworthy login check: a real turn.
  if (!claudeBin) {
    checks.add("FAIL", "claude runs a real turn", "skipped: claude not found on PATH",
      "fix the check above first.");
  } else {
    const turn = common.claudeTurnCheck(claudeBin, turnMs);
    if (turn.ok) {
      checks.add("PASS", "claude runs a real turn", JSON.stringify(turn.text.slice(0, 60)));
    } else {
      checks.add("FAIL", "claude runs a real turn",
        (turn.timedOut ? "timed out: " : "") + String(turn.error || "no output").split("\n")[0],
        "Claude Code is installed but not usable on this machine (usually: not logged in).\n" +
        common.claudeLoginFixText());
    }
  }

  // 4. daemon config
  const dinfo = common.daemonConfigInfo();
  const dcfg = dinfo.parsed;
  if (!dinfo.exists) {
    checks.add("FAIL", "daemon config", "missing at " + dinfo.path,
      "run the installer for this platform (deploy/) to create it, or set BRIDGE_CONFIG " +
      "if the daemon config lives elsewhere.");
  } else if (dinfo.error) {
    checks.add("FAIL", "daemon config", dinfo.error, "fix the JSON, then restart the daemon.");
  } else {
    checks.add("PASS", "daemon config", "parsed");
    if (dcfg.key && typeof dcfg.key === "string") {
      checks.add("PASS", "daemon key", "set (" + dcfg.key.length + " chars)");
    } else {
      checks.add("FAIL", "daemon key", 'missing "key"',
        'add a shared secret as "key" in ' + dinfo.path + " and restart the daemon; " +
        "the daemon refuses to start without one.");
    }
    const roots = Array.isArray(dcfg.allowedRoots) ? dcfg.allowedRoots : [];
    if (roots.length) {
      checks.add("PASS", "allowedRoots", roots.join(", "));
    } else {
      checks.add("FAIL", "allowedRoots", "empty",
        'set "allowedRoots" in ' + dinfo.path + " to the directories remote turns may touch " +
        "(for example ~/projects). With it empty every /run is rejected.");
    }
    // 5. claudePath still on disk -- the npm -> native migration silently
    // invalidates the pinned path and every turn then fails.
    if (dcfg.claudePath) {
      const cp = String(dcfg.claudePath);
      let exists = false;
      try { exists = require("node:fs").existsSync(cp); } catch (e) { exists = false; }
      if (exists) {
        checks.add("PASS", "claudePath on disk", cp);
      } else {
        checks.add("FAIL", "claudePath on disk", cp + " does not exist",
          "this is what a Claude Code npm-to-native migration (or an nvm version bump) leaves " +
          "behind: the pinned binary is gone, so every remote turn fails while `claude` still " +
          'works in your shell. Set "claudePath" in ' + dinfo.path + " to " +
          (claudeBin || "the output of `which claude`") + " and restart the daemon.");
      }
    } else {
      checks.add("WARN", "claudePath on disk", "not pinned in config",
        "a daemon started by launchd/systemd/schtasks does not inherit your shell PATH " +
        '(nvm, fnm, homebrew), so it may not find `claude` at all. Pin "claudePath": "' +
        (claudeBin || "/path/to/claude") + '" in ' + dinfo.path + ".");
    }
  }

  // 6. local daemon answers /health with its own key
  let localUrl = null;
  if (dcfg && dcfg.key) {
    const ep = common.localDaemonEndpoint(dcfg);
    localUrl = ep.url;
    const h = await common.probeHealth(dcfg.key, ep.url, 10000);
    const where = ep.url + "  [" + ep.source + "]";
    if (h.state === "ok") {
      const b = h.body || {};
      checks.add("PASS", "local daemon /health",
        where + "  machine=" + b.machine + " claude=" + b.claudeVersion + " uptime=" + b.uptime + "s");
      if (ep.bind === "127.0.0.1") {
        checks.add("WARN", "local daemon reachability", "bound to 127.0.0.1",
          "the daemon is only reachable from this machine. Other machines cannot send it turns. " +
          "Bring Tailscale up (or set an explicit \"bind\" IP) and restart the daemon.");
      }
    } else {
      checks.add("FAIL", "local daemon /health", where + "  " + h.detail,
        healthFixFor(h.state, "this machine"));
    }
  } else {
    checks.add("WARN", "local daemon /health", "skipped: no usable daemon config",
      "fix the daemon config checks above first.");
  }

  // 7. client.json and every configured peer
  const cinfo = common.clientConfigInfo();
  const ccfg = cinfo.parsed;
  let peerNames = [];
  if (!cinfo.exists) {
    checks.add("WARN", "client config", "missing at " + cinfo.path,
      "this machine can host turns but cannot send any. Add a peer with: " +
      "node client.js pair <name> --url http://<peer-ip>:4747 --key <shared key>");
  } else if (cinfo.error) {
    checks.add("FAIL", "client config", cinfo.error, "fix the JSON at " + cinfo.path + ".");
  } else if (!ccfg.key || typeof ccfg.key !== "string") {
    checks.add("FAIL", "client config", 'missing "key"',
      'add the shared secret as "key" in ' + cinfo.path + ".");
  } else if (!ccfg.machines || typeof ccfg.machines !== "object" ||
             Object.keys(ccfg.machines).length === 0) {
    checks.add("FAIL", "client config", 'no "machines" map',
      "add a peer with: node client.js pair <name> --url http://<peer-ip>:4747 --key <shared key>");
  } else {
    peerNames = Object.keys(ccfg.machines);
    checks.add("PASS", "client config", peerNames.length + " machine(s): " + peerNames.join(", "));
    if (dcfg && dcfg.key && dcfg.key !== ccfg.key) {
      checks.add("WARN", "key agreement", "client.json key differs from this machine's daemon key",
        "that is only correct if you deliberately run different keys per machine. Normally both " +
        "files carry the same shared secret; peers using this key will 401 against this machine.");
    }
    for (const name of peerNames) {
      const url = common.normalizeBaseUrl(ccfg.machines[name]);
      const h = await common.probeHealth(ccfg.key, url, 10000);
      if (h.state === "ok") {
        const b = h.body || {};
        checks.add("PASS", "peer " + name, url + "  machine=" + b.machine +
          " claude=" + b.claudeVersion + " active=" + b.activeJobs + " queued=" + b.queuedJobs);
      } else {
        checks.add("FAIL", "peer " + name, url + "  " + h.detail, healthFixFor(h.state, name));
      }
    }
  }

  // 8. optional: make one peer run a real turn
  if (target) {
    if (!ccfg || !ccfg.machines || !ccfg.machines[target]) {
      checks.add("FAIL", "round trip " + target, "unknown machine",
        "known machines: " + (peerNames.length ? peerNames.join(", ") : "(none)") +
        ". Add it with: node client.js pair " + target + " --url http://<ip>:4747 --key <shared key>");
    } else {
      const url = common.normalizeBaseUrl(ccfg.machines[target]);
      let repo = parsed.flags.repo;
      if (!repo) repo = await common.pickRemoteRepo(ccfg.key, url, 15000);
      if (!repo) {
        checks.add("FAIL", "round trip " + target, "no repo to run in",
          "that machine has no stored sessions, so doctor cannot guess a directory inside its " +
          "allowedRoots. Re-run with --repo <absolute path on " + target + ">.");
      } else {
        const rt = await common.roundTrip(ccfg.key, url, repo, turnMs);
        if (rt.state === "ok") {
          checks.add("PASS", "round trip " + target,
            "ran a real turn in " + repo + " and answered " + JSON.stringify(rt.text.slice(0, 60)));
          await common.dropRoundTripSession(ccfg.key, url, repo);
        } else {
          checks.add("FAIL", "round trip " + target,
            String(rt.detail || "").split("\n")[0], roundTripFixFor(rt.state, target));
        }
      }
    }
  }

  printChecks(checks.rows);
  let pass = 0, warn = 0, bad = 0;
  for (const r of checks.rows) {
    if (r.status === "PASS") pass++;
    else if (r.status === "WARN") warn++;
    else bad++;
  }
  process.stdout.write("\n" + pass + " pass, " + warn + " warn, " + bad + " fail\n");
  if (bad === 0 && !target && localUrl) {
    process.stdout.write("Tip: `node client.js doctor <machine>` also makes that peer run a real turn.\n");
  }
  process.exit(bad === 0 ? 0 : 1);
}

async function cmdPair(argv) {
  const parsed = parseSubArgs(argv, ["--url", "--key", "--repo", "--timeout"],
    ["--no-verify", "--force"], PAIR_USAGE);
  const name = parsed.positional.shift();
  if (!name) fail("pair requires a <name>\n\n" + PAIR_USAGE, 2);
  if (parsed.positional.length) fail("unexpected argument " + JSON.stringify(parsed.positional[0]) +
    "\n\n" + PAIR_USAGE, 2);
  if (!common.MACHINE_NAME_RE.test(name)) {
    fail("invalid machine name " + JSON.stringify(name) +
      ". Names must match [A-Za-z0-9._-] and be 1-64 characters.", 2);
  }
  if (!parsed.flags.url) fail("pair requires --url <url>\n\n" + PAIR_USAGE, 2);
  if (!parsed.flags.key) fail("pair requires --key <key>\n\n" + PAIR_USAGE, 2);
  const url = common.normalizeBaseUrl(parsed.flags.url);
  if (!/^https?:\/\/[^\/\s]+$/.test(url)) {
    fail("--url must look like http://<host>:<port> (got " + JSON.stringify(parsed.flags.url) + ")", 2);
  }
  const key = String(parsed.flags.key);
  const timeoutSec = parsed.flags.timeout !== undefined ? Number(parsed.flags.timeout) : null;
  if (timeoutSec !== null && (!isFinite(timeoutSec) || timeoutSec <= 0)) {
    fail("--timeout must be a positive number of seconds", 2);
  }
  const turnMs = timeoutSec !== null ? Math.round(timeoutSec * 1000) : common.CLAUDE_TURN_TIMEOUT_MS;

  const info = common.clientConfigInfo();
  if (info.exists && info.error) {
    fail(info.error + "\nRefusing to overwrite a file I cannot parse; fix it by hand first.", 2);
  }
  const cfg = info.parsed || {};
  const machines = (cfg.machines && typeof cfg.machines === "object" && !Array.isArray(cfg.machines))
    ? cfg.machines : {};

  // Never silently break the peers already in this file.
  if (cfg.key && typeof cfg.key === "string" && cfg.key !== key) {
    fail(
      "client config at " + info.path + " already has a different \"key\".\n" +
      "Every machine in one bridge shares a single key, so changing it here would break the " +
      "existing peer(s): " + (Object.keys(machines).join(", ") || "(none)") + ".\n" +
      "Either pass the key that is already in this file, or re-key every daemon and rewrite " +
      "client.json deliberately.", 2);
  }
  const existing = machines[name] ? common.normalizeBaseUrl(machines[name]) : null;
  if (existing && existing !== url && !parsed.flags.force) {
    fail(
      'machine "' + name + '" already points at ' + existing + " in " + info.path + ".\n" +
      "Refusing to overwrite it. Re-run with --force to replace it, or pick another name.", 2);
  }

  const next = {};
  for (const k of Object.keys(cfg)) next[k] = cfg[k];
  next.key = key;
  next.machines = {};
  for (const k of Object.keys(machines)) next.machines[k] = machines[k];
  next.machines[name] = url;
  const written = common.writeClientConfig(next);
  process.stdout.write(
    (existing ? "updated" : "added") + ' machine "' + name + '" -> ' + url + "\n" +
    "wrote " + written + " (" + Object.keys(next.machines).length + " machine(s): " +
    Object.keys(next.machines).join(", ") + ")\n");

  if (parsed.flags["no-verify"]) {
    process.stdout.write("skipped verification (--no-verify)\n");
    process.exit(0);
  }

  const h = await common.probeHealth(key, url, 10000);
  if (h.state !== "ok") {
    process.stderr.write("FAIL  " + name + " /health: " + h.detail + "\n" +
      "      fix: " + healthFixFor(h.state, name) + "\n");
    process.exit(1);
  }
  const hb = h.body || {};
  process.stdout.write("PASS  " + name + " /health: machine=" + hb.machine +
    " platform=" + hb.platform + " claude=" + hb.claudeVersion + "\n");

  let repo = parsed.flags.repo;
  if (!repo) repo = await common.pickRemoteRepo(key, url, 15000);
  if (!repo) {
    process.stderr.write(
      "WARN  no real turn attempted: " + name + " has no stored sessions, so I cannot guess a " +
      "directory inside its allowedRoots.\n" +
      "      fix: re-run with --repo <absolute path on " + name + ">, or just try " +
      "`node client.js doctor " + name + " --repo <path>`.\n");
    process.exit(0);
  }
  const rt = await common.roundTrip(key, url, repo, turnMs);
  if (rt.state === "ok") {
    await common.dropRoundTripSession(key, url, repo);
    process.stdout.write("Verified: " + name + " ran a real turn.\n");
    process.exit(0);
  }
  process.stderr.write("FAIL  " + name + " round trip in " + repo + ": " +
    String(rt.detail || "").split("\n")[0] + "\n" +
    "      fix: " + roundTripFixFor(rt.state, name) + "\n");
  process.exit(1);
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === "doctor") {
    await cmdDoctor(argv.slice(1));
    return;
  }
  if (argv[0] === "pair") {
    await cmdPair(argv.slice(1));
    return;
  }
  if (argv.length === 0) {
    process.stdout.write(USAGE + "\n");
    process.exit(2);
  }
  const parsed = parseArgs(argv);
  const cmd = parsed.positional.shift();
  const machineName = parsed.positional.shift();
  const asJson = !!parsed.flags.json;

  if (["run", "job", "sessions", "health", "reset", "watch"].indexOf(cmd) === -1) {
    fail("unknown command " + JSON.stringify(cmd) + "\n\n" + USAGE, 2);
  }
  if (!machineName) fail("missing <machine> argument\n\n" + USAGE, 2);

  let cfg, baseUrl;
  try {
    cfg = common.loadClientConfig();
    baseUrl = common.resolveMachine(cfg, machineName);
  } catch (e) {
    if (e instanceof common.ConfigError) fail(e.message, 2);
    throw e;
  }

  try {
    if (cmd === "run") {
      if (!parsed.flags.repo) fail("run requires --repo <path>", 2);
      let prompt;
      if (parsed.flags.stdin) {
        prompt = (await readStdin()).trim();
      } else {
        prompt = parsed.positional.join(" ");
      }
      if (!prompt) fail("empty prompt (pass it as trailing args or via --stdin)", 2);

      const timeoutSec = parsed.flags.timeout !== undefined ? Number(parsed.flags.timeout) : null;
      if (timeoutSec !== null && (!isFinite(timeoutSec) || timeoutSec <= 0)) {
        fail("--timeout must be a positive number of seconds", 2);
      }
      const timeoutMs = timeoutSec !== null ? Math.round(timeoutSec * 1000) : common.DEFAULT_TIMEOUT_MS;
      const wait = !parsed.flags["no-wait"];
      const reqBody = {
        repo: parsed.flags.repo,
        prompt: prompt,
        model: parsed.flags.model || null,
        session: parsed.flags["new"] ? "new" : "continue",
        label: common.checkLabel(parsed.flags.label),
        wait: wait,
        timeoutMs: timeoutMs,
      };
      // Client-side abort must outlive the server-side wait.
      const clientTimeout = timeoutMs + common.CLIENT_GRACE_MS;
      const res = await common.bridgeRequest(cfg, baseUrl, "POST", "/run", reqBody, clientTimeout);
      handleRunLike(machineName, res, asJson);
    } else if (cmd === "job") {
      const jobId = parsed.positional.shift();
      if (!jobId) fail("job requires a <jobId>", 2);
      const res = await common.bridgeRequest(cfg, baseUrl, "GET", "/job/" + encodeURIComponent(jobId), undefined, 30000);
      checkHttp(res);
      const body = res.body;
      if (body.status === "done" || body.status === "error") {
        printTurnResult(machineName, body, asJson);
      } else if (asJson) {
        process.stdout.write(JSON.stringify(body, null, 2) + "\n");
        process.exit(0);
      } else {
        process.stdout.write("job " + body.jobId + ": " + body.status + "\n");
        process.exit(0);
      }
    } else if (cmd === "watch") {
      await runWatch(cfg, baseUrl, machineName, parsed);
      process.exit(0);
    } else if (cmd === "sessions") {
      const res = await common.bridgeRequest(cfg, baseUrl, "GET", "/sessions", undefined, 30000);
      checkHttp(res);
      if (asJson) {
        process.stdout.write(JSON.stringify(res.body, null, 2) + "\n");
      } else {
        process.stdout.write(common.renderSessionsText(res.body, machineName) + "\n");
      }
      process.exit(0);
    } else if (cmd === "health") {
      const res = await common.bridgeRequest(cfg, baseUrl, "GET", "/health", undefined, 30000);
      checkHttp(res);
      if (asJson) {
        process.stdout.write(JSON.stringify(res.body, null, 2) + "\n");
      } else {
        const b = res.body;
        process.stdout.write(
          "ok: " + b.ok + "  machine: " + b.machine + "  platform: " + b.platform + "\n" +
          "claude: " + b.claudeVersion + "  uptime: " + b.uptime + "\n" +
          "active: " + b.activeJobs + "  queued: " + b.queuedJobs + "\n"
        );
      }
      process.exit(0);
    } else if (cmd === "reset") {
      if (!parsed.flags.repo) fail("reset requires --repo <path>", 2);
      const allLabels = !!parsed.flags["all-labels"];
      if (allLabels && parsed.flags.label !== undefined) {
        fail("--all-labels and --label are mutually exclusive", 2);
      }
      const resetLabel = common.checkLabel(parsed.flags.label);
      const resetBody = allLabels
        ? { repo: parsed.flags.repo, allLabels: true }
        : { repo: parsed.flags.repo, label: resetLabel };
      const res = await common.bridgeRequest(cfg, baseUrl, "POST", "/reset", resetBody, 30000);
      checkHttp(res);
      if (asJson) {
        process.stdout.write(JSON.stringify(res.body, null, 2) + "\n");
      } else if (allLabels) {
        const dropped = res.body && typeof res.body.dropped === "number" ? res.body.dropped : "?";
        process.stdout.write("dropped " + dropped + " session(s) for " + parsed.flags.repo + "\n");
      } else {
        process.stdout.write("session reset for " + parsed.flags.repo + " (label " + resetLabel + ")\n");
      }
      process.exit(0);
    }
  } catch (e) {
    if (e instanceof common.TransportError) fail(e.message, 2);
    if (e instanceof common.ConfigError) fail(e.message, 2);
    throw e;
  }

  function handleRunLike(machine, res, json) {
    if (res.status === 200) {
      printTurnResult(machine, res.body, json);
    } else if (res.status === 202) {
      printStillRunning(machine, res.body, json);
    } else {
      checkHttp(res);
    }
  }

  function checkHttp(res) {
    if (res.status === 401) {
      fail("authentication failed (401) -- check that client.json key matches the daemon key", 2);
    }
    if (res.status >= 400) {
      const msg = res.body && (res.body.error || res.body.errorText || res.body.raw);
      fail("HTTP " + res.status + (msg ? ": " + msg : ""), 1);
    }
  }
}

main().catch(function (e) {
  if (e instanceof common.TransportError || e instanceof common.ConfigError) {
    fail(e.message, 2);
  }
  process.stderr.write("error: " + (e && e.message ? e.message : String(e)) + "\n");
  process.exit(1);
});
