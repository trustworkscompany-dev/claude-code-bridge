#!/usr/bin/env node
"use strict";
// client.js -- command-line front end for claude-bridge.
//
// Talks to a claude-bridge daemon running on another machine over the private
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

async function main() {
  const argv = process.argv.slice(2);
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
