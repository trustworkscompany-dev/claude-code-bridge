"use strict";
// common.js -- shared client-side helpers for Claude OPP.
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

// ---------------------------------------------------------------------------
// Diagnostics + pairing helpers.
//
// Used only by the `doctor` and `pair` commands in client.js. Everything above
// this line is untouched, so the existing commands keep their exact behavior.
// ---------------------------------------------------------------------------

const { spawnSync } = require("node:child_process");

const DEFAULT_DAEMON_PORT = 4747;
const CLAUDE_TURN_TIMEOUT_MS = 120000; // a cold `claude -p` can take a while
const ROUNDTRIP_PROMPT = "Reply with exactly: OPP_OK";
const ROUNDTRIP_TOKEN = "OPP_OK";
const ROUNDTRIP_LABEL = "opp-doctor";
const MACHINE_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

// Where the DAEMON on this machine keeps its config (mirrors daemon.js).
function daemonConfigPath() {
  if (process.env.BRIDGE_CONFIG) return path.resolve(process.env.BRIDGE_CONFIG);
  return path.join(os.homedir(), ".claude-bridge", "config.json");
}

// Read a JSON file without throwing. Returns
// { path, exists, raw, parsed, error } -- parsed is null when absent or bad.
function readJsonInfo(p) {
  const out = { path: p, exists: false, raw: null, parsed: null, error: null };
  let raw;
  try {
    raw = fs.readFileSync(p, "utf8");
  } catch (e) {
    if (e && e.code === "ENOENT") return out;
    out.error = "cannot read " + p + ": " + e.message;
    return out;
  }
  out.exists = true;
  out.raw = raw;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    out.error = p + " is not valid JSON: " + e.message;
    return out;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    out.error = p + " must contain a JSON object";
    return out;
  }
  out.parsed = parsed;
  return out;
}

function daemonConfigInfo() { return readJsonInfo(daemonConfigPath()); }
function clientConfigInfo() { return readJsonInfo(clientConfigPath()); }

// First IPv4 in the Tailscale CGNAT range 100.64.0.0/10, or null.
function tailscaleIpv4() {
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const addr of ifs[name] || []) {
      if (addr.family !== "IPv4" && addr.family !== 4) continue;
      const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(addr.address);
      if (!m) continue;
      const a = Number(m[1]), b = Number(m[2]);
      if (a === 100 && b >= 64 && b <= 127) return addr.address;
    }
  }
  return null;
}

// Where the local daemon should be listening, per its own config.
// Mirrors daemon.js resolveBind() so doctor probes the same address.
function localDaemonEndpoint(daemonCfg) {
  const bindConf = daemonCfg && typeof daemonCfg.bind === "string" ? daemonCfg.bind : "TAILSCALE";
  let ip, source;
  if (bindConf !== "TAILSCALE") {
    ip = bindConf;
    source = 'config.bind "' + bindConf + '"';
  } else {
    const ts = tailscaleIpv4();
    if (ts) {
      ip = ts;
      source = "bind=TAILSCALE -> " + ts;
    } else {
      ip = "127.0.0.1";
      source = "bind=TAILSCALE but no 100.64/10 interface found -> loopback fallback";
    }
  }
  const port = daemonCfg && typeof daemonCfg.port === "number" ? daemonCfg.port : DEFAULT_DAEMON_PORT;
  const host = (ip === "0.0.0.0" || ip === "::" || ip === "*") ? "127.0.0.1" : ip;
  return { url: "http://" + host + ":" + port, bind: ip, port: port, source: source };
}

// Resolve `claude` on PATH the way a human shell would. Returns a path or null.
function whichClaude() {
  const cmd = process.platform === "win32" ? "where" : "which";
  let r;
  try {
    r = spawnSync(cmd, ["claude"], { encoding: "utf8", windowsHide: true });
  } catch (e) {
    return null;
  }
  if (!r || r.status !== 0 || !r.stdout) return null;
  const line = r.stdout.split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean)[0];
  return line || null;
}

// The ONLY trustworthy login check: run a real turn.
//
// `claude auth status` has been observed reporting a stale "logged in" against a
// months-old credential record while every real turn failed with an expired
// token, so it is never used here.
// Returns { ok, text, error, timedOut }.
function claudeTurnCheck(bin, timeoutMs) {
  const out = { ok: false, text: "", error: null, timedOut: false };
  const ms = timeoutMs || CLAUDE_TURN_TIMEOUT_MS;
  let r;
  try {
    r = spawnSync(bin, ["-p", "say OK"], { encoding: "utf8", timeout: ms, windowsHide: true });
  } catch (e) {
    out.error = e && e.message ? e.message : String(e);
    return out;
  }
  const stderr = String((r && r.stderr) || "").trim();
  out.text = String((r && r.stdout) || "").trim();
  if (r && r.error) {
    out.timedOut = r.error.code === "ETIMEDOUT";
    out.error = out.timedOut
      ? "no answer within " + Math.round(ms / 1000) + "s"
      : (r.error.message || String(r.error));
    return out;
  }
  if (r && r.signal) {
    out.timedOut = true;
    out.error = "killed by " + r.signal + " after " + Math.round(ms / 1000) + "s";
    return out;
  }
  if (r && r.status === 0 && out.text) {
    out.ok = true;
    return out;
  }
  out.error = stderr || out.text || ("exit code " + (r ? r.status : "?"));
  return out;
}

// The remediation text for a failed real turn. Kept in one place because the
// stale-status red herring costs hours every time someone rediscovers it.
function claudeLoginFixText() {
  return "run `claude`, then `/login` (a browser opens and a human must finish it). " +
    "Do NOT trust `claude auth status` -- it has reported a stale \"logged in\" " +
    "while every real turn failed with an expired token; only a real turn proves it.";
}

// GET /health against a daemon, classified.
// Returns { state: "ok" | "unauthorized" | "http" | "unreachable", detail, body }.
async function probeHealth(key, baseUrl, timeoutMs) {
  let res;
  try {
    res = await bridgeRequest({ key: key }, baseUrl, "GET", "/health", undefined, timeoutMs || 10000);
  } catch (e) {
    return { state: "unreachable", detail: e && e.message ? e.message : String(e), body: null };
  }
  if (res.status === 401) {
    return { state: "unauthorized", detail: "HTTP 401 (shared key mismatch)", body: res.body };
  }
  if (res.status !== 200) {
    const msg = res.body && (res.body.error || res.body.raw);
    return { state: "http", detail: "HTTP " + res.status + (msg ? ": " + msg : ""), body: res.body };
  }
  return { state: "ok", detail: null, body: res.body };
}

// Pick a repo path known to be inside the peer's allowedRoots by reading its
// stored sessions. /health does not expose allowedRoots, so this is the only
// read-only way to learn a legal path. Returns a path or null.
async function pickRemoteRepo(key, baseUrl, timeoutMs) {
  let res;
  try {
    res = await bridgeRequest({ key: key }, baseUrl, "GET", "/sessions", undefined, timeoutMs || 15000);
  } catch (e) {
    return null;
  }
  if (res.status !== 200) return null;
  const info = normalizeSessions(res.body, null);
  for (const s of info.sessions) {
    if (s && typeof s.repo === "string" && s.repo) return s.repo;
  }
  return null;
}

// A real round trip: make the peer run an actual turn and echo a token back.
// Returns { state, detail, text } where state is one of
//   "ok" | "unauthorized" | "wrongText" | "turnFailed" | "timeout" | "http" | "unreachable"
async function roundTrip(key, baseUrl, repo, timeoutMs) {
  const ms = timeoutMs || CLAUDE_TURN_TIMEOUT_MS;
  const body = {
    repo: repo,
    prompt: ROUNDTRIP_PROMPT,
    model: null,
    session: "new",
    label: ROUNDTRIP_LABEL,
    wait: true,
    timeoutMs: ms,
  };
  let res;
  try {
    res = await bridgeRequest({ key: key }, baseUrl, "POST", "/run", body, ms + CLIENT_GRACE_MS);
  } catch (e) {
    return { state: "unreachable", detail: e && e.message ? e.message : String(e), text: "" };
  }
  if (res.status === 401) {
    return { state: "unauthorized", detail: "HTTP 401 (shared key mismatch)", text: "" };
  }
  if (res.status === 202) {
    return {
      state: "timeout",
      detail: "the daemon accepted the turn but it had not finished in " +
        Math.round(ms / 1000) + "s (jobId " + (res.body && res.body.jobId) + ")",
      text: "",
    };
  }
  if (res.status !== 200) {
    const msg = res.body && (res.body.error || res.body.errorText || res.body.raw);
    return { state: "http", detail: "HTTP " + res.status + (msg ? ": " + msg : ""), text: "" };
  }
  const b = res.body || {};
  const text = String(b.text === undefined || b.text === null ? "" : b.text).trim();
  if (b.status === "error" || b.isError) {
    return { state: "turnFailed", detail: String(b.errorText || text || "turn failed").trim(), text: text };
  }
  if (text.indexOf(ROUNDTRIP_TOKEN) === -1) {
    return { state: "wrongText", detail: "peer answered but without " + ROUNDTRIP_TOKEN, text: text };
  }
  return { state: "ok", detail: null, text: text };
}

// Best-effort cleanup of the throwaway session a round trip creates.
async function dropRoundTripSession(key, baseUrl, repo) {
  try {
    await bridgeRequest({ key: key }, baseUrl, "POST", "/reset",
      { repo: repo, label: ROUNDTRIP_LABEL }, 15000);
  } catch (e) {
    // Cleanup is cosmetic; never let it affect the diagnosis.
  }
}

// Write client.json atomically with owner-only permissions (it holds the key).
function writeClientConfig(obj) {
  const p = clientConfigPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = p + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, p);
  try { fs.chmodSync(p, 0o600); } catch (e) { /* best effort on Windows */ }
  return p;
}

function normalizeBaseUrl(url) {
  return String(url).replace(/\/+$/, "");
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
  // diagnostics + pairing (additive)
  DEFAULT_DAEMON_PORT,
  CLAUDE_TURN_TIMEOUT_MS,
  ROUNDTRIP_PROMPT,
  ROUNDTRIP_TOKEN,
  ROUNDTRIP_LABEL,
  MACHINE_NAME_RE,
  daemonConfigPath,
  readJsonInfo,
  daemonConfigInfo,
  clientConfigInfo,
  tailscaleIpv4,
  localDaemonEndpoint,
  whichClaude,
  claudeTurnCheck,
  claudeLoginFixText,
  probeHealth,
  pickRemoteRepo,
  roundTrip,
  dropRoundTripSession,
  writeClientConfig,
  normalizeBaseUrl,
};
