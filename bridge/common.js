"use strict";
// common.js -- shared client-side helpers for claude-bridge.
//
// Config loading, machine resolution, the authenticated HTTP call against a
// daemon, and the shared formatting used by both front ends (client.js CLI and
// mcp_server.js). daemon.js deliberately does NOT import this file: the daemon
// stays a single self-contained file that can be copied to a machine on its own.
// See the README for setup and the HTTP API.

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const DEFAULT_TIMEOUT_MS = 600000; // matches daemon /run default
const CLIENT_GRACE_MS = 30000; // client waits this much longer than the server-side wait

// v2: sessions are keyed by repo + label. Same validation as the daemon.
const DEFAULT_LABEL = "default";
const LABEL_RE = /^[A-Za-z0-9._-]{1,64}$/;
const DEFAULT_ROTATE_WARN_TOKENS = 100000;

class ConfigError extends Error {}
class TransportError extends Error {}

function clientConfigPath() {
  if (process.env.BRIDGE_CLIENT_CONFIG) return process.env.BRIDGE_CLIENT_CONFIG;
  return path.join(os.homedir(), ".claude-bridge", "client.json");
}

function loadClientConfig() {
  const p = clientConfigPath();
  let raw;
  try {
    raw = fs.readFileSync(p, "utf8");
  } catch (e) {
    throw new ConfigError(
      "Client config not found at " + p + "\n" +
      'Create it with: { "key": "<shared secret>", ' +
      '"machines": { "<name>": "http://<private-ip>:4747" } }\n' +
      'The machine names are yours to choose (for example "workstation", "server", "laptop") ' +
      "and must match the daemons you want to reach."
    );
  }
  let cfg;
  try {
    cfg = JSON.parse(raw);
  } catch (e) {
    throw new ConfigError("Client config at " + p + " is not valid JSON: " + e.message);
  }
  if (!cfg || typeof cfg !== "object") {
    throw new ConfigError("Client config at " + p + " must be a JSON object");
  }
  if (!cfg.key || typeof cfg.key !== "string") {
    throw new ConfigError('Client config at ' + p + ' is missing "key" (the shared secret)');
  }
  if (!cfg.machines || typeof cfg.machines !== "object" || Object.keys(cfg.machines).length === 0) {
    throw new ConfigError('Client config at ' + p + ' has no "machines" map ({ name: baseUrl })');
  }
  return cfg;
}

function machineNames(cfg) {
  return Object.keys(cfg.machines);
}

function resolveMachine(cfg, name) {
  const url = cfg.machines[name];
  if (!url) {
    throw new ConfigError(
      'Unknown machine "' + name + '". Known machines: ' + machineNames(cfg).join(", ")
    );
  }
  return String(url).replace(/\/+$/, "");
}

// Perform one HTTP request against a daemon.
// Returns { status, body } where body is the parsed JSON (or { raw } if not JSON).
// Throws TransportError on network failure / timeout.
async function bridgeRequest(cfg, baseUrl, method, urlPath, body, timeoutMs) {
  const opts = {
    method: method,
    headers: { "x-bridge-key": cfg.key },
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body !== undefined) {
    opts.headers["content-type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(baseUrl + urlPath, opts);
  } catch (e) {
    let msg = e && e.message ? e.message : String(e);
    if (e && e.cause && e.cause.message) msg = msg + " (" + e.cause.message + ")";
    if (e && (e.name === "TimeoutError" || e.name === "AbortError")) {
      msg = "request timed out after " + timeoutMs + " ms";
    }
    throw new TransportError("Cannot reach " + baseUrl + urlPath + ": " + msg);
  }
  const text = await res.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch (e) {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed };
}

// Validate a session label client-side so a typo fails before a round trip.
// Returns the label; throws ConfigError when malformed.
function checkLabel(label) {
  if (label === undefined || label === null || label === "") return DEFAULT_LABEL;
  const s = String(label);
  if (!LABEL_RE.test(s)) {
    throw new ConfigError(
      'Invalid session label ' + JSON.stringify(s) +
      ". Labels must match [A-Za-z0-9._-] and be 1-64 characters."
    );
  }
  return s;
}

// Format a token count as K with one decimal, e.g. 87000 -> "87.0K".
function fmtTokens(n) {
  if (typeof n !== "number" || !isFinite(n)) return "?";
  return (n / 1000).toFixed(1) + "K";
}

// Format a USD cost, e.g. 0.4231 -> "$0.42".
function fmtCost(n) {
  if (typeof n !== "number" || !isFinite(n)) return "?";
  return "$" + n.toFixed(2);
}

// Normalize a GET /sessions payload into one shape both renderers can use.
// v2 daemon: { machine, rotateWarnTokens, sessions: [ {...} ] }
// v1 daemon: { machine, "<repo>": { sessionId, updated, branch }, ... }
// Returns { version, machine, rotateWarnTokens, sessions: [...], legacyNote }.
function normalizeSessions(body, fallbackMachine) {
  const out = {
    version: 2,
    machine: fallbackMachine || "?",
    rotateWarnTokens: DEFAULT_ROTATE_WARN_TOKENS,
    sessions: [],
    legacyNote: null,
  };
  if (!body || typeof body !== "object") {
    out.legacyNote = "The daemon returned no usable /sessions payload.";
    return out;
  }
  if (typeof body.machine === "string" && body.machine) out.machine = body.machine;

  if (Array.isArray(body.sessions)) {
    if (typeof body.rotateWarnTokens === "number" && isFinite(body.rotateWarnTokens)) {
      out.rotateWarnTokens = body.rotateWarnTokens;
    }
    out.sessions = body.sessions.filter(function (s) { return s && typeof s === "object"; });
    return out;
  }

  // Old v1 flat shape: repo path -> record. Degrade instead of crashing.
  out.version = 1;
  out.legacyNote =
    "This daemon is still running the v1 /sessions API: no session labels, no token " +
    "accounting and no rotation threshold. Upgrade the daemon on this machine to v2.";
  for (const key of Object.keys(body)) {
    if (key === "machine") continue;
    const s = body[key];
    if (!s || typeof s !== "object") continue;
    out.sessions.push({
      repo: s.repo || key,
      label: DEFAULT_LABEL,
      sessionId: s.sessionId,
      branch: s.branch,
      updated: s.updated,
      turns: undefined,
      contextTokens: undefined,
      cumulative: undefined,
      rotateSuggested: false,
    });
  }
  out.sessions.sort(function (a, b) {
    return String(b.updated || "").localeCompare(String(a.updated || ""));
  });
  return out;
}

function pad(s, n) {
  s = String(s === undefined || s === null ? "" : s);
  while (s.length < n) s += " ";
  return s;
}

// Human-readable table for a GET /sessions payload, tolerant of the v1 shape.
function renderSessionsText(body, fallbackMachine) {
  const info = normalizeSessions(body, fallbackMachine);
  const lines = [];
  lines.push(
    "machine: " + info.machine +
    "   rotation threshold: " + fmtTokens(info.rotateWarnTokens) +
    " context tokens"
  );
  if (info.legacyNote) lines.push("WARNING: " + info.legacyNote);
  if (info.sessions.length === 0) {
    lines.push("(no stored sessions)");
    return lines.join("\n");
  }
  const rows = info.sessions.map(function (s) {
    const cum = s.cumulative && typeof s.cumulative === "object" ? s.cumulative : {};
    return {
      flag: s.rotateSuggested ? "!" : " ",
      label: s.label || DEFAULT_LABEL,
      turns: typeof s.turns === "number" ? String(s.turns) : "?",
      ctx: fmtTokens(s.contextTokens),
      cost: fmtCost(cum.costUsd),
      updated: s.updated || "?",
      repo: s.repo || "?",
    };
  });
  const w = { label: 5, turns: 5, ctx: 6, cost: 6, updated: 7 };
  for (const r of rows) {
    for (const k of Object.keys(w)) {
      if (r[k].length > w[k]) w[k] = r[k].length;
    }
  }
  lines.push(
    "  " + pad("LABEL", w.label) + "  " + pad("TURNS", w.turns) + "  " + pad("CTX", w.ctx) +
    "  " + pad("COST", w.cost) + "  " + pad("UPDATED", w.updated) + "  REPO"
  );
  for (const r of rows) {
    lines.push(
      r.flag + " " + pad(r.label, w.label) + "  " + pad(r.turns, w.turns) + "  " + pad(r.ctx, w.ctx) +
      "  " + pad(r.cost, w.cost) + "  " + pad(r.updated, w.updated) + "  " + r.repo
    );
  }
  const over = rows.filter(function (r) { return r.flag === "!"; });
  if (over.length) {
    lines.push("");
    lines.push(
      "! = at or over the rotation threshold (" + over.length + " session" +
      (over.length === 1 ? "" : "s") + "). Have the remote session write a handoff doc " +
      "into the repo, then reset that label so the next turn starts fresh."
    );
  }
  return lines.join("\n");
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  CLIENT_GRACE_MS,
  DEFAULT_LABEL,
  LABEL_RE,
  DEFAULT_ROTATE_WARN_TOKENS,
  ConfigError,
  TransportError,
  clientConfigPath,
  loadClientConfig,
  machineNames,
  resolveMachine,
  bridgeRequest,
  checkLabel,
  fmtTokens,
  fmtCost,
  normalizeSessions,
  renderSessionsText,
};
