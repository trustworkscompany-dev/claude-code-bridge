#!/usr/bin/env node
"use strict";
// mcp_server.js -- MCP stdio server for claude-bridge.
//
// Exposes the bridge as MCP tools (bridge_run / bridge_job / bridge_sessions /
// bridge_health / bridge_reset) so a local Claude Code session can delegate
// turns to a repo on another machine.
// Newline-delimited JSON-RPC 2.0 on stdin/stdout (NO Content-Length framing).
// stdout carries ONLY JSON-RPC frames; all logging goes to stderr.
// Register with: claude mcp add bridge -- node /abs/path/to/bridge/mcp_server.js
// See the README for setup.

const common = require("./common.js");

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "claude-bridge", version: "2.0.0" };

function log(msg) {
  process.stderr.write("[mcp_server] " + msg + "\n");
}

// Load config once at startup so machine names appear in tool descriptions.
let CFG = null;
let CFG_ERROR = null;
try {
  CFG = common.loadClientConfig();
} catch (e) {
  CFG_ERROR = e && e.message ? e.message : String(e);
  log("config load failed: " + CFG_ERROR);
}

const KNOWN = CFG ? common.machineNames(CFG) : [];
const MACHINES_NOTE = KNOWN.length
  ? "Known machines: " + KNOWN.join(", ") + "."
  : "No machines configured (client.json missing or invalid).";

const machineProp = {
  type: "string",
  description: "Name of the target machine from client.json. " + MACHINES_NOTE,
};

const LABEL_NOTE =
  "Sessions are keyed by repo AND label, so ONE repo can host many independent " +
  "conversations at once. Give each distinct task its own session_label (e.g. " +
  "\"harvest\", \"ci-triage\", \"docs\") to keep its context separate; omit it to use " +
  "the shared \"default\" thread. Never create an extra repo just to get an isolated " +
  "conversation -- that is what labels are for. Turns still serialize per repo " +
  "(the git working tree is shared), so labels give separate memory, not parallel writes.";

const labelProp = {
  type: "string",
  description:
    "Session label within the repo (default \"default\"). Matches [A-Za-z0-9._-], 1-64 chars. " +
    LABEL_NOTE,
};

const TOOLS = [
  {
    name: "bridge_run",
    description:
      "Run a headless Claude Code turn in a repo on another machine and return its result. Use this " +
      "to delegate coding or analysis work to a repo that lives on a different box. The machine is " +
      "named by the client.json entry for its daemon, not by hostname. " +
      "Long operations may return a job id to poll with bridge_job. " +
      LABEL_NOTE + " " +
      "Every result carries a header line with the session's context size and turn count; when it " +
      "says the session should be rotated, have the remote session write a handoff doc into the " +
      "repo and then call bridge_reset for that label. " + MACHINES_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        machine: machineProp,
        repo: {
          type: "string",
          description: "Absolute path of the repo on the remote machine (must be inside the daemon's allowed roots).",
        },
        prompt: {
          type: "string",
          description: "The prompt for the remote Claude Code turn.",
        },
        model: {
          type: "string",
          description: "Optional model override (e.g. claude-haiku-4-5-20251001). Omit for the remote default.",
        },
        session_label: labelProp,
        new_session: {
          type: "boolean",
          description: "Set true to force a fresh session instead of continuing the stored session for this repo+label.",
        },
        timeout_sec: {
          type: "number",
          description: "Server-side wait timeout in seconds (default 600). If exceeded, the job keeps running and a job id is returned.",
        },
      },
      required: ["machine", "repo", "prompt"],
    },
  },
  {
    name: "bridge_job",
    description:
      "Poll a job started by bridge_run that was still running (returned a job id). " +
      "Returns the result text once the job finishes. " + MACHINES_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        machine: machineProp,
        job_id: { type: "string", description: "The job id returned by bridge_run." },
      },
      required: ["machine", "job_id"],
    },
  },
  {
    name: "bridge_sessions",
    description:
      "List the stored Claude Code sessions on a remote machine: repo, label, turn count, current " +
      "context size, cumulative cost and last-updated time, plus the rotation threshold and which " +
      "sessions are at or over it. Use to see what the remote box has been working on, which " +
      "labels already exist for a repo, and which threads need rotating. " + MACHINES_NOTE,
    inputSchema: {
      type: "object",
      properties: { machine: machineProp },
      required: ["machine"],
    },
  },
  {
    name: "bridge_health",
    description:
      "Check that a remote claude-bridge daemon is up: machine name, platform, claude version, " +
      "uptime, active and queued jobs. Use before delegating work if unsure the box is reachable. " +
      MACHINES_NOTE,
    inputSchema: {
      type: "object",
      properties: { machine: machineProp },
      required: ["machine"],
    },
  },
  {
    name: "bridge_reset",
    description:
      "Drop a stored Claude Code session on a remote machine so the next bridge_run starts fresh. " +
      "Resets one repo+label pair by default. Use when a session is confused or stale, and " +
      "especially after a rotation warning: first have the remote session write a handoff doc into " +
      "the repo, then reset that label so the next turn starts clean and reads the doc. " + MACHINES_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        machine: machineProp,
        repo: { type: "string", description: "Absolute repo path on the remote machine whose session should be dropped." },
        session_label: labelProp,
        all_labels: {
          type: "boolean",
          description: "Set true to drop every labelled session for this repo instead of just one. Ignores session_label.",
        },
      },
      required: ["machine", "repo"],
    },
  },
];

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function sendResult(id, result) {
  send({ jsonrpc: "2.0", id: id, result: result });
}

function sendError(id, code, message) {
  send({ jsonrpc: "2.0", id: id === undefined ? null : id, error: { code: code, message: message } });
}

function textResult(text, isError) {
  return { content: [{ type: "text", text: text }], isError: !!isError };
}

function requireCfg() {
  if (!CFG) {
    throw new common.ConfigError("client.json could not be loaded: " + CFG_ERROR);
  }
  return CFG;
}

function argStr(args, name) {
  const v = args[name];
  if (typeof v !== "string" || v.length === 0) {
    throw new common.ConfigError("missing or invalid required argument: " + name);
  }
  return v;
}

async function callTool(name, args) {
  args = args && typeof args === "object" ? args : {};
  const cfg = requireCfg();

  if (name === "bridge_run") {
    const machine = argStr(args, "machine");
    const repo = argStr(args, "repo");
    const prompt = argStr(args, "prompt");
    const baseUrl = common.resolveMachine(cfg, machine);
    const timeoutSec = typeof args.timeout_sec === "number" && args.timeout_sec > 0 ? args.timeout_sec : null;
    const timeoutMs = timeoutSec !== null ? Math.round(timeoutSec * 1000) : common.DEFAULT_TIMEOUT_MS;
    const body = {
      repo: repo,
      prompt: prompt,
      model: typeof args.model === "string" && args.model ? args.model : null,
      session: args.new_session ? "new" : "continue",
      label: common.checkLabel(args.session_label),
      wait: true,
      timeoutMs: timeoutMs,
    };
    const res = await common.bridgeRequest(cfg, baseUrl, "POST", "/run", body, timeoutMs + common.CLIENT_GRACE_MS);
    return finishedTurnResult(machine, repo, res);
  }

  if (name === "bridge_job") {
    const machine = argStr(args, "machine");
    const jobId = argStr(args, "job_id");
    const baseUrl = common.resolveMachine(cfg, machine);
    const res = await common.bridgeRequest(cfg, baseUrl, "GET", "/job/" + encodeURIComponent(jobId), undefined, 30000);
    if (res.status >= 400) return httpErrorResult(res);
    const b = res.body;
    if (b.status === "done" || b.status === "error") {
      return finishedTurnResult(machine, b.repo || "", res);
    }
    return textResult("job " + (b.jobId || jobId) + " is still " + (b.status || "running") + ". Poll again with bridge_job.", false);
  }

  if (name === "bridge_sessions") {
    const machine = argStr(args, "machine");
    const baseUrl = common.resolveMachine(cfg, machine);
    const res = await common.bridgeRequest(cfg, baseUrl, "GET", "/sessions", undefined, 30000);
    if (res.status >= 400) return httpErrorResult(res);
    return textResult(common.renderSessionsText(res.body, machine), false);
  }

  if (name === "bridge_health") {
    const machine = argStr(args, "machine");
    const baseUrl = common.resolveMachine(cfg, machine);
    const res = await common.bridgeRequest(cfg, baseUrl, "GET", "/health", undefined, 30000);
    if (res.status >= 400) return httpErrorResult(res);
    return textResult(JSON.stringify(res.body, null, 2), false);
  }

  if (name === "bridge_reset") {
    const machine = argStr(args, "machine");
    const repo = argStr(args, "repo");
    const baseUrl = common.resolveMachine(cfg, machine);
    const allLabels = !!args.all_labels;
    const label = common.checkLabel(args.session_label);
    const body = allLabels ? { repo: repo, allLabels: true } : { repo: repo, label: label };
    const res = await common.bridgeRequest(cfg, baseUrl, "POST", "/reset", body, 30000);
    if (res.status >= 400) return httpErrorResult(res);
    if (allLabels) {
      const dropped = res.body && typeof res.body.dropped === "number" ? res.body.dropped : "?";
      return textResult(
        "dropped " + dropped + " session(s) for " + repo + " on " + machine +
        " (all labels). The next bridge_run for any label starts fresh.",
        false
      );
    }
    return textResult(
      "session reset for " + repo + " (label " + label + ") on " + machine +
      ". The next bridge_run with this label starts a fresh conversation.",
      false
    );
  }

  throw new common.ConfigError("unknown tool: " + name);
}

function finishedTurnResult(machine, repo, res) {
  const b = res.body;
  if (res.status === 202) {
    return textResult(
      "Turn is still running on " + machine + " (server-side wait timed out). jobId: " + b.jobId +
      ". Poll with bridge_job {machine: \"" + machine + "\", job_id: \"" + b.jobId + "\"}.",
      false
    );
  }
  if (res.status >= 400) return httpErrorResult(res);
  const header = turnHeader(machine, repo, b);
  const rotate = rotateNotice(repo || b.repo || "?", b);
  const prefix = header + "\n" + rotate;
  if (b.status === "error" || b.isError) {
    return textResult(prefix + (b.errorText || b.text || "remote turn failed"), true);
  }
  return textResult(prefix + (b.text !== undefined ? b.text : ""), false);
}

// One-line status header the calling model always sees, e.g.
// [workstation /srv/repos/example label=docs session=uuid 7710ms ctx=87.0K turns=12 cost=$0.42]
function turnHeader(machine, repo, b) {
  const parts = [machine, repo || b.repo || "?"];
  if (b.label) parts.push("label=" + b.label);
  parts.push("session=" + (b.sessionId || "?"));
  parts.push(typeof b.durMs === "number" ? b.durMs + "ms" : "?");
  if (typeof b.contextTokens === "number") parts.push("ctx=" + common.fmtTokens(b.contextTokens));
  if (typeof b.turns === "number") parts.push("turns=" + b.turns);
  if (typeof b.cumulativeCostUsd === "number") parts.push("cost=" + common.fmtCost(b.cumulativeCostUsd));
  return "[" + parts.join(" ") + "]";
}

// Explicit, unmissable rotation instruction on its own line. Returns "" (no line)
// when the session is under threshold or the daemon sent no accounting fields.
function rotateNotice(repo, b) {
  if (!b.rotateSuggested) return "";
  const ctx = common.fmtTokens(b.contextTokens);
  const threshold = typeof b.rotateWarnTokens === "number"
    ? common.fmtTokens(b.rotateWarnTokens)
    : common.fmtTokens(common.DEFAULT_ROTATE_WARN_TOKENS);
  const label = b.label || common.DEFAULT_LABEL;
  return (
    "ROTATE THIS SESSION: the remote session for " + repo + " (label " + label + ") has reached " +
    ctx + " context tokens, at or over the " + threshold + " rotation threshold, so it should be " +
    "rotated rather than continued. Before resetting it, send one more bridge_run asking that " +
    "session to write a handoff document into the repo (current state, decisions made, open " +
    "questions, next steps), then call bridge_reset with this repo and session_label; the next " +
    "bridge_run starts a fresh session that can read the handoff document.\n"
  );
}

function httpErrorResult(res) {
  const msg = res.body && (res.body.error || res.body.errorText || res.body.raw);
  const auth = res.status === 401 ? " (auth failed -- check the shared key in client.json)" : "";
  return textResult("HTTP " + res.status + auth + (msg ? ": " + msg : ""), true);
}

async function handleMessage(msg) {
  const id = msg.id;
  const method = msg.method;

  if (method === "initialize") {
    sendResult(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
    });
    return;
  }
  if (method === "notifications/initialized") {
    return; // notification, no response
  }
  if (method === "ping") {
    sendResult(id, {});
    return;
  }
  if (method === "tools/list") {
    sendResult(id, { tools: TOOLS });
    return;
  }
  if (method === "tools/call") {
    const params = msg.params || {};
    let result;
    try {
      result = await callTool(params.name, params.arguments);
    } catch (e) {
      const emsg = e && e.message ? e.message : String(e);
      result = textResult(emsg, true);
    }
    sendResult(id, result);
    return;
  }
  // Unknown method: error for requests, silence for notifications.
  if (id !== undefined) {
    sendError(id, -32601, "Method not found: " + method);
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", function (chunk) {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      sendError(null, -32700, "Parse error");
      continue;
    }
    Promise.resolve(handleMessage(msg)).catch(function (e) {
      log("internal error: " + (e && e.stack ? e.stack : String(e)));
      if (msg && msg.id !== undefined) {
        sendError(msg.id, -32603, "Internal error: " + (e && e.message ? e.message : String(e)));
      }
    });
  }
});
process.stdin.on("end", function () {
  process.exit(0);
});

log("claude-bridge MCP server started. " + MACHINES_NOTE);
