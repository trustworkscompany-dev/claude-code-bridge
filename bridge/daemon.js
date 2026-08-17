#!/usr/bin/env node
/*
 * claude-bridge daemon (single file, zero deps, Node >= 18)
 *
 * Runs headless `claude -p` turns in allowed repos on this machine and exposes
 * them over an authenticated HTTP API intended for a private network (Tailscale
 * or equivalent), never the public internet. Keeps one Claude Code session per
 * repo + label so remote conversations have continuity, and serializes turns
 * per repo so two of them never write the same working tree at once.
 *
 * Config: ~/.claude-bridge/config.json (or --config <path> / BRIDGE_CONFIG).
 * State (log, sessions.json, transcript.jsonl) lives beside the config.
 * See the README for the config schema and the HTTP API. ASCII only.
 */

"use strict";

const http = require("node:http");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const os = require("node:os");

const IS_WIN = process.platform === "win32";
const MAX_BODY = 10 * 1024 * 1024; // 10 MB
const TRUNC = 4000;
const DEFAULT_GLOBAL_CAP = 2; // max concurrent turns machine-wide; see config.maxConcurrentTurns
const FINISHED_KEEP = 50;
const KILL_GRACE_MS = 5000;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function resolveConfigPath() {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--config");
  if (i !== -1 && argv[i + 1]) return path.resolve(argv[i + 1]);
  if (process.env.BRIDGE_CONFIG) return path.resolve(process.env.BRIDGE_CONFIG);
  return path.join(os.homedir(), ".claude-bridge", "config.json");
}

const CONFIG_PATH = resolveConfigPath();
const STATE_DIR = path.dirname(CONFIG_PATH);
const LOG_PATH = path.join(STATE_DIR, "daemon.log");
const SESSIONS_PATH = path.join(STATE_DIR, "sessions.json");
const TRANSCRIPT_PATH = path.join(STATE_DIR, "transcript.jsonl");

function log(msg) {
  const line = "[" + new Date().toISOString() + "] " + msg;
  try {
    process.stderr.write(line + "\n");
  } catch (e) { /* ignore */ }
  try {
    fs.appendFileSync(LOG_PATH, line + "\n");
  } catch (e) { /* ignore */ }
}

let config;
try {
  const raw = fs.readFileSync(CONFIG_PATH, "utf8");
  config = JSON.parse(raw);
} catch (e) {
  process.stderr.write("FATAL: cannot read config at " + CONFIG_PATH + ": " + e.message + "\n");
  process.exit(1);
}

if (!config || typeof config.key !== "string" || config.key.length === 0) {
  process.stderr.write("FATAL: config " + CONFIG_PATH + " has no \"key\". Refusing to start.\n");
  process.exit(1);
}

const PORT = Number(config.port) || 4747;
const BIND_CONF = typeof config.bind === "string" ? config.bind : "TAILSCALE";
const ALLOWED_ROOTS_RAW = Array.isArray(config.allowedRoots) ? config.allowedRoots : [];
const PERMISSION_ARGS = Array.isArray(config.permissionArgs)
  ? config.permissionArgs
  : ["--dangerously-skip-permissions"];
const DEFAULT_MODEL = config.defaultModel || null;
// 90 minutes. Long enough for real multi-step work; a 30 minute cap turned out
// to be too tight and silently killed long jobs near the finish line.
const MAX_TURN_MS = Number(config.maxTurnMs) || 5400000;
const ROTATE_WARN_TOKENS = Number(config.rotateWarnTokens) > 0 ? Number(config.rotateWarnTokens) : 100000;
// Concurrent turns machine-wide. Turns on the SAME repo always serialize
// regardless of this value (the per-repo mutex protects the working tree).
const GLOBAL_CAP = Number(config.maxConcurrentTurns) > 0
  ? Math.floor(Number(config.maxConcurrentTurns))
  : DEFAULT_GLOBAL_CAP;

const KEY_HASH = crypto.createHash("sha256").update(config.key, "utf8").digest();

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

const MODEL_RE = /^[A-Za-z0-9.:_-]+$/;
const SESSION_RE = /^[A-Za-z0-9-]+$/;
const LABEL_RE = /^[A-Za-z0-9._-]{1,64}$/;
const DEFAULT_LABEL = "default";

function normForCompare(p) {
  let r = path.resolve(p);
  if (IS_WIN) r = r.toLowerCase();
  return r;
}

function realpathOrNull(p) {
  try {
    return fs.realpathSync(p);
  } catch (e) {
    return null;
  }
}

const ALLOWED_ROOTS = ALLOWED_ROOTS_RAW.map(function (r) {
  const rp = realpathOrNull(r);
  return normForCompare(rp || r);
});

function insideAllowedRoots(repoReal) {
  const target = normForCompare(repoReal);
  for (const root of ALLOWED_ROOTS) {
    if (target === root) return true;
    const withSep = root.endsWith(path.sep) ? root : root + path.sep;
    if (target.startsWith(withSep)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Generic spawn-and-capture (never a shell unless explicitly requested)
// ---------------------------------------------------------------------------

function spawnCapture(cmd, args, opts) {
  // opts: {cwd, stdinData, timeoutMs, shell, onSpawn}
  opts = opts || {};
  return new Promise(function (resolve) {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd || undefined,
        shell: !!opts.shell,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) {
      resolve({ code: -1, stdout: "", stderr: "spawn failed: " + e.message, killed: false, error: e });
      return;
    }
    let stdout = "";
    let stderr = "";
    let killed = false;
    let settled = false;
    let termTimer = null;
    let killTimer = null;

    if (opts.onSpawn) {
      try { opts.onSpawn(child); } catch (e) { /* ignore */ }
    }

    function clearTimers() {
      if (termTimer) clearTimeout(termTimer);
      if (killTimer) clearTimeout(killTimer);
    }

    if (opts.timeoutMs && opts.timeoutMs > 0) {
      termTimer = setTimeout(function () {
        killed = true;
        try { child.kill("SIGTERM"); } catch (e) { /* ignore */ }
        killTimer = setTimeout(function () {
          try { child.kill("SIGKILL"); } catch (e) { /* ignore */ }
        }, KILL_GRACE_MS);
      }, opts.timeoutMs);
    }

    let lineBuf = "";
    child.stdout.on("data", function (d) {
      const s = d.toString("utf8");
      stdout += s;
      if (!opts.onStdoutLine) return;
      lineBuf += s;
      let nl;
      while ((nl = lineBuf.indexOf("\n")) !== -1) {
        const line = lineBuf.slice(0, nl);
        lineBuf = lineBuf.slice(nl + 1);
        try { opts.onStdoutLine(line); } catch (e) { /* never let a watcher kill the turn */ }
      }
    });
    child.stderr.on("data", function (d) { stderr += d.toString("utf8"); });

    child.on("error", function (e) {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve({ code: -1, stdout: stdout, stderr: stderr + "\nspawn error: " + e.message, killed: killed, error: e });
    });

    child.on("close", function (code, signal) {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve({
        code: code === null ? -1 : code,
        signal: signal || null,
        stdout: stdout,
        stderr: stderr,
        killed: killed,
      });
    });

    if (typeof opts.stdinData === "string") {
      child.stdin.on("error", function () { /* EPIPE etc */ });
      child.stdin.write(opts.stdinData);
      child.stdin.end();
    } else {
      child.stdin.end();
    }
  });
}

function whichSync(cmd, args) {
  try {
    const r = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true });
    if (r.status === 0 && r.stdout) {
      const line = r.stdout.split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean)[0];
      return line || null;
    }
  } catch (e) { /* ignore */ }
  return null;
}

// ---------------------------------------------------------------------------
// Claude binary resolution
// ---------------------------------------------------------------------------

// Invocation descriptor:
//   { mode: "direct", cmd, prefixArgs, shell:false }  posix binary or node+cli.js
//   { mode: "cmd-shell", cmd, prefixArgs, shell:true } win32 .cmd fallback
let claudeInvoke = null;
let claudeVersion = "unknown";

function resolveClaude() {
  let resolved = null;
  if (config.claudePath) {
    resolved = path.resolve(config.claudePath);
    if (!fs.existsSync(resolved)) {
      log("WARNING: config.claudePath " + resolved + " does not exist; falling back to probe");
      resolved = null;
    }
  }
  // Prefer the native binary. Recent claude versions migrate from the npm
  // package (which shipped cli.js) to a native executable in ~/.local/bin, and
  // the npm package becomes a thin wrapper with NO cli.js. That migration can
  // happen under a running daemon, so probe the native path FIRST.
  if (!resolved) {
    const nativeCandidates = IS_WIN
      ? [path.join(os.homedir(), ".local", "bin", "claude.exe")]
      : [path.join(os.homedir(), ".local", "bin", "claude")];
    for (const c of nativeCandidates) {
      if (fs.existsSync(c)) { resolved = c; break; }
    }
    if (resolved) log("claude: using native install at " + resolved);
  }
  if (!resolved) {
    if (IS_WIN) {
      resolved = whichSync("where", ["claude.exe"]) ||
        whichSync("where", ["claude.cmd"]) || whichSync("where", ["claude"]);
    } else {
      resolved = whichSync("which", ["claude"]);
    }
  }
  if (!resolved) {
    log("FATAL: cannot resolve claude binary (config.claudePath / which / where all failed)");
    process.exit(1);
  }
  resolved = path.resolve(resolved);

  if (IS_WIN && resolved.toLowerCase().endsWith(".cmd")) {
    // .cmd cannot be spawned without a shell. Prefer the underlying cli.js.
    const candidates = [];
    if (process.env.APPDATA) {
      candidates.push(path.join(process.env.APPDATA, "npm", "node_modules", "@anthropic-ai", "claude-code", "cli.js"));
    }
    // Also look next to the .cmd shim itself (npm prefix layout).
    candidates.push(path.join(path.dirname(resolved), "node_modules", "@anthropic-ai", "claude-code", "cli.js"));
    let cliJs = null;
    for (const c of candidates) {
      if (fs.existsSync(c)) { cliJs = c; break; }
    }
    if (cliJs) {
      claudeInvoke = { mode: "direct", cmd: process.execPath, prefixArgs: [cliJs], shell: false };
      log("claude resolved: " + resolved + " -> node " + cliJs + " (direct spawn, no shell)");
      return;
    }
    // Fallback: spawn the .cmd via shell. Prompt always goes via stdin and
    // model/session ids are regex-validated, so only fixed flags hit the shell.
    claudeInvoke = { mode: "cmd-shell", cmd: "\"" + resolved + "\"", prefixArgs: [], shell: true };
    log("claude resolved: " + resolved + " (WARNING: cli.js not found, using shell:true fallback for .cmd)");
    return;
  }

  claudeInvoke = { mode: "direct", cmd: resolved, prefixArgs: [], shell: false };
  log("claude resolved: " + resolved + " (direct spawn, no shell)");
}

async function probeClaudeVersion() {
  const r = await spawnCapture(
    claudeInvoke.cmd,
    claudeInvoke.prefixArgs.concat(["--version"]),
    { shell: claudeInvoke.shell, timeoutMs: 30000 }
  );
  if (r.code === 0) {
    claudeVersion = r.stdout.trim().split(/\r?\n/)[0] || "unknown";
  } else {
    claudeVersion = "unknown (probe failed: exit " + r.code + ")";
    log("WARNING: claude --version probe failed: exit " + r.code + " stderr: " + tail(r.stderr, 500));
  }
}

// ---------------------------------------------------------------------------
// Bind address resolution
// ---------------------------------------------------------------------------

function resolveBind() {
  if (BIND_CONF !== "TAILSCALE") return BIND_CONF;
  // A machine's Tailscale IPv4 always lives in the CGNAT range 100.64.0.0/10.
  // Reading it off the interfaces avoids shelling out to the tailscale CLI,
  // which misbehaves outside a login session (macOS GUI-bundle CLI tries to
  // start the app when run under launchd and prints an error instead of an IP).
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const addr of ifs[name] || []) {
      if (addr.family !== "IPv4" && addr.family !== 4) continue;
      const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(addr.address);
      if (!m) continue;
      const a = Number(m[1]), b = Number(m[2]);
      if (a === 100 && b >= 64 && b <= 127) return addr.address; // 100.64.0.0/10
    }
  }
  // Fallback: try the CLI anyway (covers exotic setups), then loopback.
  const cmds = IS_WIN
    ? [["tailscale", ["ip", "-4"]], ["C:\\Program Files\\Tailscale\\tailscale.exe", ["ip", "-4"]]]
    : [["tailscale", ["ip", "-4"]], ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", ["ip", "-4"]]];
  for (const [cmd, args] of cmds) {
    const out = whichSyncRun(cmd, args);
    if (out) return out;
  }
  log("WARNING WARNING WARNING: bind=TAILSCALE but no Tailscale interface (100.64/10) was found and `tailscale ip -4` failed. FALLING BACK to 127.0.0.1 -- the daemon will NOT be reachable from the other machine.");
  return "127.0.0.1";
}

function whichSyncRun(cmd, args) {
  try {
    const r = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true });
    if (r.status === 0 && r.stdout) {
      const line = r.stdout.split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean)[0];
      if (line && /^\d+\.\d+\.\d+\.\d+$/.test(line)) return line;
    }
  } catch (e) { /* ignore */ }
  return null;
}

// ---------------------------------------------------------------------------
// Sessions store
// ---------------------------------------------------------------------------

const SESSIONS_VERSION = 2;

// In memory the store is the INNER map only: "<repoKey>|<label>" -> record.
// On disk it is wrapped as { version: 2, sessions: {...} }.
let sessions = {};
// Set when a turn fails with an auth error; cleared by the next successful turn.
let authBroken = null;

function sessionKeyFor(repoKey, label) {
  return repoKey + "|" + label;
}

function repoKeyOfSessionKey(key) {
  const i = key.lastIndexOf("|");
  return i === -1 ? key : key.slice(0, i);
}

function zeroCumulative() {
  return { input: 0, output: 0, cacheCreation: 0, cacheRead: 0, costUsd: 0 };
}

function num(v) {
  const n = Number(v);
  return isFinite(n) ? n : 0;
}

function normalizeRecord(rec, repo, label) {
  const c = (rec && typeof rec.cumulative === "object" && rec.cumulative) ? rec.cumulative : {};
  return {
    repo: typeof (rec && rec.repo) === "string" ? rec.repo : repo,
    label: typeof (rec && rec.label) === "string" ? rec.label : label,
    sessionId: (rec && rec.sessionId) || null,
    branch: (rec && rec.branch) || null,
    updated: (rec && rec.updated) || new Date().toISOString(),
    turns: num(rec && rec.turns),
    contextTokens: num(rec && rec.contextTokens),
    cumulative: {
      input: num(c.input),
      output: num(c.output),
      cacheCreation: num(c.cacheCreation),
      cacheRead: num(c.cacheRead),
      costUsd: num(c.costUsd),
    },
  };
}

// Returns {sessions, migrated}. A v1 file (no "version" field) is the flat shape
// { "<repo>": {sessionId, updated, branch} } and MUST be converted losslessly.
function loadSessionsFile() {
  let raw = null;
  try {
    if (fs.existsSync(SESSIONS_PATH)) raw = fs.readFileSync(SESSIONS_PATH, "utf8");
  } catch (e) {
    log("WARNING: cannot read " + SESSIONS_PATH + " (" + e.message + "), starting with empty sessions");
    return { sessions: {}, migrated: false };
  }
  if (raw === null || raw.trim() === "") return { sessions: {}, migrated: false };

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    log("WARNING: cannot parse " + SESSIONS_PATH + " (" + e.message + "), starting with empty sessions");
    return { sessions: {}, migrated: false };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    log("WARNING: " + SESSIONS_PATH + " is not an object, starting with empty sessions");
    return { sessions: {}, migrated: false };
  }

  if (typeof parsed.version === "number") {
    const inner = (parsed.sessions && typeof parsed.sessions === "object") ? parsed.sessions : {};
    const out = {};
    for (const key of Object.keys(inner)) {
      const rec = inner[key];
      if (!rec || typeof rec !== "object") continue;
      const label = typeof rec.label === "string" ? rec.label : DEFAULT_LABEL;
      out[key] = normalizeRecord(rec, rec.repo || repoKeyOfSessionKey(key), label);
    }
    return { sessions: out, migrated: false };
  }

  // v1 flat shape -> v2.
  const out = {};
  const moved = [];
  for (const repo of Object.keys(parsed)) {
    const rec = parsed[repo];
    if (!rec || typeof rec !== "object") continue;
    const key = sessionKeyFor(normForCompare(repo), DEFAULT_LABEL);
    out[key] = normalizeRecord(
      {
        repo: repo,
        label: DEFAULT_LABEL,
        sessionId: rec.sessionId || null,
        branch: rec.branch || null,
        updated: rec.updated || new Date().toISOString(),
      },
      repo,
      DEFAULT_LABEL
    );
    moved.push(key + " -> sessionId=" + (out[key].sessionId || "none"));
  }
  log("MIGRATION: sessions.json v1 -> v" + SESSIONS_VERSION + ": " + moved.length + " entr" +
    (moved.length === 1 ? "y" : "ies") + " migrated" + (moved.length ? " [" + moved.join(", ") + "]" : ""));
  return { sessions: out, migrated: true };
}

function saveSessions() {
  try {
    fs.writeFileSync(
      SESSIONS_PATH,
      JSON.stringify({ version: SESSIONS_VERSION, sessions: sessions }, null, 2) + "\n"
    );
  } catch (e) {
    log("ERROR: cannot write sessions.json: " + e.message);
  }
}

(function initSessions() {
  const loaded = loadSessionsFile();
  sessions = loaded.sessions;
  if (loaded.migrated) {
    saveSessions();
    log("MIGRATION: wrote v" + SESSIONS_VERSION + " sessions.json to " + SESSIONS_PATH);
  }
})();

function rotateSuggestedFor(contextTokens) {
  return num(contextTokens) >= ROTATE_WARN_TOKENS;
}

// ---------------------------------------------------------------------------
// Live activity: summarize stream-json events into a short human-readable feed
// so a watcher can see what a turn is doing while it runs.
// ---------------------------------------------------------------------------

const EVENTS_KEEP = 40;

function summarizeToolUse(name, input) {
  const inp = input && typeof input === "object" ? input : {};
  const first = function (keys) {
    for (const k of keys) if (typeof inp[k] === "string" && inp[k]) return inp[k];
    return "";
  };
  switch (name) {
    case "Bash": return "bash: " + head(String(inp.command || ""), 90);
    case "Read": return "read " + head(String(inp.file_path || ""), 90);
    case "Write": return "write " + head(String(inp.file_path || ""), 90);
    case "Edit": return "edit " + head(String(inp.file_path || ""), 90);
    case "Glob": return "glob " + head(String(inp.pattern || ""), 60);
    case "Grep": return "grep " + head(String(inp.pattern || ""), 60);
    case "Task": return "subagent: " + head(String(inp.description || ""), 60);
    case "TodoWrite": return "updating todos";
    default: {
      const d = first(["description", "file_path", "pattern", "command", "prompt"]);
      return name + (d ? " " + head(d, 70) : "");
    }
  }
}

function pushEvent(job, text) {
  if (!text) return;
  job.events = job.events || [];
  job.events.push({ t: Date.now(), text: text });
  if (job.events.length > EVENTS_KEEP) job.events.splice(0, job.events.length - EVENTS_KEEP);
  job.lastEventAt = Date.now();
}

// Parse one stream-json line into a feed entry. Unknown shapes are ignored --
// this is display only and must never affect the turn's result.
function recordEvent(job, line) {
  const s = String(line || "").trim();
  if (!s || s[0] !== "{") return;
  let d;
  try { d = JSON.parse(s); } catch (e) { return; }
  if (!d || typeof d !== "object") return;

  if (d.type === "system" && d.subtype === "init") {
    pushEvent(job, "session started");
    return;
  }
  if (d.type === "assistant" && d.message && Array.isArray(d.message.content)) {
    for (const c of d.message.content) {
      if (!c || typeof c !== "object") continue;
      if (c.type === "tool_use") {
        job.toolCalls = num(job.toolCalls) + 1;
        pushEvent(job, summarizeToolUse(c.name, c.input));
      } else if (c.type === "text" && typeof c.text === "string" && c.text.trim()) {
        pushEvent(job, "says: " + head(c.text.trim().replace(/\s+/g, " "), 100));
      }
    }
    const u = d.message.usage;
    if (u) {
      const ctx = num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens);
      if (ctx > 0) job.liveContextTokens = ctx;
    }
    return;
  }
  if (d.type === "user" && d.message && Array.isArray(d.message.content)) {
    for (const c of d.message.content) {
      if (c && c.type === "tool_result" && c.is_error) pushEvent(job, "tool error");
    }
    return;
  }
  if (d.type === "result") pushEvent(job, "turn complete");
}

// ---------------------------------------------------------------------------
// True context size, read from claude's own session transcript.
//
// The `usage` object in claude's result JSON AGGREGATES every internal API call
// made during the turn, so a tool-heavy turn reports a far larger number than
// the conversation actually is (measured: 67.5K on a busy turn that sat between
// two 33K turns). That makes it useless as a fullness signal.
//
// The last assistant entry in the session transcript carries the usage of the
// FINAL API call, whose prompt IS the current conversation. That is the honest
// number. Verified: transcript said 10 + 724 + 33980 = 34714, matching the
// reported 34.7K on a single-call turn.
// ---------------------------------------------------------------------------

function projectSlug(repoPath) {
  // claude stores transcripts under ~/.claude/projects/<slug>/<sessionId>.jsonl
  // where slug is the absolute path with every non-alphanumeric char -> "-".
  // e.g. /home/user/repo -> -home-user-repo ; C:\repos\demo -> C--repos-demo
  return String(repoPath).replace(/[^A-Za-z0-9]/g, "-");
}

function findTranscript(repoPath, sessionId) {
  if (!sessionId) return null;
  const base = path.join(os.homedir(), ".claude", "projects");
  const direct = path.join(base, projectSlug(repoPath), sessionId + ".jsonl");
  if (fs.existsSync(direct)) return direct;
  // Slug rule could drift; fall back to scanning project dirs for the id.
  try {
    for (const d of fs.readdirSync(base)) {
      const p = path.join(base, d, sessionId + ".jsonl");
      if (fs.existsSync(p)) return p;
    }
  } catch (e) { /* ignore */ }
  return null;
}

function readTailUtf8(file, maxBytes) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

// Returns the true context size in tokens, or null if it cannot be determined.
function trueContextTokens(repoPath, sessionId) {
  try {
    const file = findTranscript(repoPath, sessionId);
    if (!file) return null;
    // 512 KB of tail is far more than enough to contain the final assistant
    // entry; a single entry with a big tool result can still be large.
    const text = readTailUtf8(file, 512 * 1024);
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line || line[0] !== "{") continue; // skip a partial first line
      let d;
      try { d = JSON.parse(line); } catch (e) { continue; }
      const u = d && d.message && d.message.usage;
      if (!u) continue;
      const ctx = num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens);
      if (ctx > 0) return ctx;
    }
  } catch (e) {
    log("trueContextTokens failed: " + e.message);
  }
  return null;
}

function appendTranscript(entry) {
  try {
    fs.appendFileSync(TRANSCRIPT_PATH, JSON.stringify(entry) + "\n");
  } catch (e) {
    log("ERROR: cannot append transcript.jsonl: " + e.message);
  }
}

function tail(s, n) {
  if (typeof s !== "string") return "";
  return s.length > n ? s.slice(s.length - n) : s;
}

function head(s, n) {
  if (typeof s !== "string") return "";
  return s.length > n ? s.slice(0, n) : s;
}

// ---------------------------------------------------------------------------
// Job registry + scheduling
// ---------------------------------------------------------------------------

const jobs = new Map(); // jobId -> job
const finishedOrder = []; // jobIds, oldest first
const pendingQueue = []; // jobs waiting to start, FIFO
const activeRepos = new Set(); // normalized repo paths currently running
let activeCount = 0;

function newJobId() {
  return crypto.randomBytes(8).toString("hex");
}

function publicJob(job) {
  const out = { jobId: job.id, status: job.status, label: job.label };
  if (job.status === "done" || job.status === "error") {
    out.text = job.text;
    out.sessionId = job.sessionId;
    out.durMs = job.durMs;
    out.exit = job.exit;
    out.isError = job.isError;
    out.turns = num(job.turns);
    out.contextTokens = num(job.contextTokens);
    out.rotateSuggested = !!job.rotateSuggested;
    // Send the actual threshold so clients never render a stale default.
    out.rotateWarnTokens = ROTATE_WARN_TOKENS;
    out.cumulativeCostUsd = num(job.cumulativeCostUsd);
    if (job.errorText) out.errorText = job.errorText;
  }
  return out;
}

function finishJob(job, fields) {
  Object.assign(job, fields);
  job.finishedAt = Date.now();
  activeCount--;
  activeRepos.delete(job.repoKey);
  finishedOrder.push(job.id);
  while (finishedOrder.length > FINISHED_KEEP) {
    const old = finishedOrder.shift();
    jobs.delete(old);
  }
  log("job " + job.id + " finished status=" + job.status + " exit=" + job.exit + " durMs=" + job.durMs + " repo=" + job.repo);
  const waiters = job.waiters;
  job.waiters = [];
  for (const w of waiters) {
    try { w(); } catch (e) { /* ignore */ }
  }
  schedule();
}

function schedule() {
  while (activeCount < GLOBAL_CAP) {
    let idx = -1;
    for (let i = 0; i < pendingQueue.length; i++) {
      if (!activeRepos.has(pendingQueue[i].repoKey)) { idx = i; break; }
    }
    if (idx === -1) break;
    const job = pendingQueue.splice(idx, 1)[0];
    activeCount++;
    activeRepos.add(job.repoKey);
    runJob(job).catch(function (e) {
      log("job " + job.id + " internal error: " + (e && e.stack ? e.stack : e));
      if (job.status === "running" || job.status === "queued") {
        finishJob(job, {
          status: "error",
          text: "",
          sessionId: null,
          durMs: Date.now() - (job.startedAt || Date.now()),
          exit: -1,
          isError: true,
          errorText: "daemon internal error: " + String(e && e.message ? e.message : e),
        });
      }
    });
  }
}

async function gitBranch(repo) {
  const r = await spawnCapture("git", ["-C", repo, "rev-parse", "--abbrev-ref", "HEAD"], { timeoutMs: 15000 });
  if (r.code === 0) return r.stdout.trim();
  return null; // not a git repo (or git missing) -> skip branch check
}

// Recognize a claude auth failure from its result text.
function isAuthFailure(text) {
  const t = String(text || "").toLowerCase();
  return (
    t.indexOf("not logged in") !== -1 ||
    t.indexOf("oauth access token has expired") !== -1 ||
    t.indexOf("authentication_error") !== -1 ||
    t.indexOf("failed to authenticate") !== -1 ||
    t.indexOf("please run /login") !== -1
  );
}

const AUTH_HINT =
  "Claude on this machine is not authenticated (the stored token is expired or missing). " +
  "Fix it on THIS machine, interactively: run `claude auth login` there, approve in the browser, " +
  "then retry. Note `claude auth status` can still report loggedIn:true with a dead token.";

async function runJob(job) {
  job.status = "running";
  job.startedAt = Date.now();

  // Seed the reported accounting from the stored record so that a failed turn
  // still reports the session's real state instead of zeros.
  const seed = sessions[job.sessionKey];
  if (seed) {
    job.turns = num(seed.turns);
    job.contextTokens = num(seed.contextTokens);
    job.cumulativeCostUsd = num(seed.cumulative && seed.cumulative.costUsd);
    job.rotateSuggested = rotateSuggestedFor(seed.contextTokens);
  }

  // Fail fast if a previous turn proved auth is dead: claude would otherwise
  // retry for ~3 minutes before returning the same thing.
  if (authBroken) {
    log("job " + job.id + " short-circuited: auth breaker tripped at " + authBroken.at);
    finishJob(job, {
      status: "error",
      text: "",
      sessionId: null,
      durMs: 0,
      exit: null,
      isError: true,
      errorText: "REMOTE AUTH EXPIRED on " + os.hostname() + ". " + AUTH_HINT +
        " (first seen " + authBroken.at + ": " + authBroken.detail + ")",
    });
    return;
  }

  log("job " + job.id + " started repo=" + job.repo + " label=" + job.label + " session=" + job.sessionMode + " model=" + (job.model || "default"));

  // Resolve resume id + branch at run time (not enqueue time).
  let resumeId = null;
  const branch = await gitBranch(job.repo);
  if (job.sessionMode === "new") {
    resumeId = null;
  } else if (job.sessionMode === "continue") {
    const stored = sessions[job.sessionKey];
    if (stored && stored.sessionId) {
      if (branch !== null && stored.branch && stored.branch !== branch) {
        log("job " + job.id + " branch changed (" + stored.branch + " -> " + branch + "), starting NEW session");
        resumeId = null;
      } else {
        resumeId = stored.sessionId;
      }
    }
  } else {
    resumeId = job.sessionMode; // explicit, already validated
  }

  // stream-json (requires --verbose under -p) emits newline-delimited events as
  // the turn runs, instead of staying silent until the end. That is what makes
  // live progress visible; the final "result" event carries the same payload the
  // old plain-json format returned.
  const args = claudeInvoke.prefixArgs.concat(["-p", "--output-format", "stream-json", "--verbose"]);
  if (job.model) args.push("--model", job.model);
  if (resumeId) args.push("--resume", resumeId);
  for (const a of PERMISSION_ARGS) args.push(a);

  const t0 = Date.now();
  const r = await spawnCapture(claudeInvoke.cmd, args, {
    cwd: job.repo,
    shell: claudeInvoke.shell,
    stdinData: job.prompt,
    timeoutMs: MAX_TURN_MS,
    onSpawn: function (child) { job.child = child; },
    onStdoutLine: function (line) { recordEvent(job, line); },
  });
  job.child = null;
  const durMs = Date.now() - t0;

  if (r.killed) {
    finishJob(job, {
      status: "error", text: "", sessionId: null, durMs: durMs, exit: r.code, isError: true,
      errorText: "turn killed after maxTurnMs=" + MAX_TURN_MS + "ms. stderr tail: " + tail(r.stderr, TRUNC),
    });
    appendTranscript(transcriptEntry(job, "", durMs, r.code));
    return;
  }

  // stream-json emits many newline-delimited events; the turn's payload is the
  // final {"type":"result"} event. Scan from the end so trailing noise cannot
  // hide it. Falls back to whole-stdout parse if a plain-json build is in use.
  let parsed = null;
  {
    const lines = String(r.stdout).split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line || line[0] !== "{") continue;
      let d;
      try { d = JSON.parse(line); } catch (e) { continue; }
      if (d && d.type === "result") { parsed = d; break; }
    }
    if (!parsed) {
      try { parsed = JSON.parse(r.stdout); } catch (e) { parsed = null; }
    }
  }

  if (r.code !== 0 || !parsed || typeof parsed !== "object") {
    // claude exits nonzero on auth failure, so check the raw output here too --
    // this path runs before the parsed-result breaker below.
    const combined = (parsed && parsed.result ? String(parsed.result) : "") + " " + r.stdout + " " + r.stderr;
    let why = r.code !== 0 ? "claude exited " + r.code : "could not parse claude stdout as JSON";
    if (isAuthFailure(combined)) {
      authBroken = { at: new Date().toISOString(), detail: "claude exited " + r.code + " with an authentication error" };
      log("AUTH BREAKER TRIPPED (nonzero exit): job " + job.id);
      why = "REMOTE AUTH EXPIRED on " + os.hostname() + ". " + AUTH_HINT + " Raw:";
    }
    finishJob(job, {
      status: "error", text: "", sessionId: null, durMs: durMs, exit: r.code, isError: true,
      errorText: why + " stderr tail: " + tail(r.stderr, TRUNC) + " | stdout tail: " + tail(r.stdout, TRUNC),
    });
    appendTranscript(transcriptEntry(job, "", durMs, r.code));
    return;
  }

  const text = typeof parsed.result === "string" ? parsed.result : JSON.stringify(parsed.result || "");
  const sessionId = parsed.session_id || null;
  const isError = !!parsed.is_error;

  // Auth failures are permanent until a human re-logs-in on this machine, and
  // claude burns ~3 minutes retrying before reporting them. Trip a breaker so
  // later turns fail in milliseconds with an actionable message instead.
  if (isError && isAuthFailure(text)) {
    authBroken = { at: new Date().toISOString(), detail: head(text, 300) };
    log("AUTH BREAKER TRIPPED: " + head(text, 200));
  } else if (!isError) {
    authBroken = null;
  }

  // Token accounting. contextTokens is the CURRENT conversation size, read from
  // the session transcript's final API call -- NOT the result JSON's `usage`,
  // which aggregates every internal API call in the turn and therefore spikes on
  // tool-heavy turns. It is overwritten every turn and legitimately goes DOWN
  // after a compaction. It is the only value the rotation threshold may watch.
  // The cumulative sums below aggregate per-turn work for spend awareness only
  // and must never drive rotateSuggested.
  const usage = (parsed.usage && typeof parsed.usage === "object") ? parsed.usage : {};
  const turnInput = num(usage.input_tokens);
  const turnOutput = num(usage.output_tokens);
  const turnCacheCreation = num(usage.cache_creation_input_tokens);
  const turnCacheRead = num(usage.cache_read_input_tokens);
  const turnCost = num(parsed.total_cost_usd);
  const aggregateTokens = turnInput + turnCacheRead + turnCacheCreation;
  const trueCtx = trueContextTokens(job.repo, sessionId);
  const contextTokens = trueCtx === null ? aggregateTokens : trueCtx;
  if (trueCtx === null) {
    log("job " + job.id + " WARNING: no transcript for session " + sessionId +
      "; contextTokens falls back to the aggregate (may over-report on tool-heavy turns)");
  }

  // A fresh (non-resumed) session starts its counters over.
  const prev = resumeId ? sessions[job.sessionKey] : null;
  const prevCum = (prev && prev.cumulative) ? prev.cumulative : zeroCumulative();
  const record = {
    repo: job.repo,
    label: job.label,
    sessionId: sessionId,
    branch: branch || null,
    updated: new Date().toISOString(),
    turns: num(prev && prev.turns) + 1,
    contextTokens: contextTokens,
    cumulative: {
      input: num(prevCum.input) + turnInput,
      output: num(prevCum.output) + turnOutput,
      cacheCreation: num(prevCum.cacheCreation) + turnCacheCreation,
      cacheRead: num(prevCum.cacheRead) + turnCacheRead,
      costUsd: num(prevCum.costUsd) + turnCost,
    },
  };

  job.turns = record.turns;
  job.contextTokens = record.contextTokens;
  job.cumulativeCostUsd = record.cumulative.costUsd;
  job.rotateSuggested = rotateSuggestedFor(record.contextTokens);

  if (sessionId) {
    sessions[job.sessionKey] = record;
    saveSessions();
  }
  if (job.rotateSuggested) {
    log("job " + job.id + " ROTATE SUGGESTED: " + job.sessionKey + " contextTokens=" +
      record.contextTokens + " >= rotateWarnTokens=" + ROTATE_WARN_TOKENS);
  }

  finishJob(job, {
    status: isError ? "error" : "done",
    text: text,
    sessionId: sessionId,
    durMs: durMs,
    exit: r.code,
    isError: isError,
    errorText: isError ? tail(r.stderr, TRUNC) || head(text, TRUNC) : undefined,
  });
  appendTranscript(transcriptEntry(job, text, durMs, r.code));
}

function transcriptEntry(job, resultText, durMs, exit) {
  return {
    ts: new Date().toISOString(),
    machine: os.hostname(),
    repo: job.repo,
    label: job.label,
    prompt: head(job.prompt, TRUNC),
    resultText: head(resultText, TRUNC),
    sessionId: job.sessionId || null,
    durMs: durMs,
    exit: exit,
    jobId: job.id,
  };
}

function waitForJob(job, ms) {
  return new Promise(function (resolve) {
    if (job.status === "done" || job.status === "error") { resolve(true); return; }
    let timer = null;
    function onDone() {
      if (timer) clearTimeout(timer);
      resolve(true);
    }
    job.waiters.push(onDone);
    timer = setTimeout(function () {
      const i = job.waiters.indexOf(onDone);
      if (i !== -1) job.waiters.splice(i, 1);
      resolve(false);
    }, ms);
  });
}

// ---------------------------------------------------------------------------
// HTTP layer
// ---------------------------------------------------------------------------

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function authOk(req) {
  const got = req.headers["x-bridge-key"];
  if (typeof got !== "string" || got.length === 0) return false;
  const gotHash = crypto.createHash("sha256").update(got, "utf8").digest();
  return crypto.timingSafeEqual(gotHash, KEY_HASH);
}

function readBody(req) {
  return new Promise(function (resolve, reject) {
    let size = 0;
    const chunks = [];
    req.on("data", function (d) {
      size += d.length;
      if (size > MAX_BODY) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(d);
    });
    req.on("end", function () { resolve(Buffer.concat(chunks).toString("utf8")); });
    req.on("error", reject);
  });
}

async function handleRun(req, res) {
  let bodyRaw;
  try {
    bodyRaw = await readBody(req);
  } catch (e) {
    sendJson(res, e.message === "body too large" ? 413 : 400, { error: e.message });
    return;
  }
  let body;
  try {
    body = JSON.parse(bodyRaw || "{}");
  } catch (e) {
    sendJson(res, 400, { error: "invalid JSON body: " + e.message });
    return;
  }

  const repoIn = body.repo;
  const prompt = body.prompt;
  if (typeof repoIn !== "string" || repoIn.length === 0) {
    sendJson(res, 400, { error: "repo (absolute path) is required" });
    return;
  }
  if (typeof prompt !== "string" || prompt.length === 0) {
    sendJson(res, 400, { error: "prompt is required" });
    return;
  }
  if (!path.isAbsolute(repoIn)) {
    sendJson(res, 400, { error: "repo must be an absolute path" });
    return;
  }
  const repoReal = realpathOrNull(repoIn);
  if (!repoReal) {
    sendJson(res, 400, { error: "repo does not exist: " + repoIn });
    return;
  }
  let st;
  try { st = fs.statSync(repoReal); } catch (e) { st = null; }
  if (!st || !st.isDirectory()) {
    sendJson(res, 400, { error: "repo is not a directory: " + repoIn });
    return;
  }
  if (!insideAllowedRoots(repoReal)) {
    sendJson(res, 400, { error: "repo is outside allowedRoots" });
    return;
  }

  let model = body.model || DEFAULT_MODEL || null;
  if (model !== null) {
    if (typeof model !== "string" || !MODEL_RE.test(model)) {
      sendJson(res, 400, { error: "invalid model (must match " + String(MODEL_RE) + ")" });
      return;
    }
  }

  const label = body.label === undefined || body.label === null ? DEFAULT_LABEL : body.label;
  if (typeof label !== "string" || !LABEL_RE.test(label)) {
    sendJson(res, 400, {
      error: "invalid label " + JSON.stringify(label) +
        ": must be 1-64 characters of letters, digits, dot, underscore or hyphen (" + String(LABEL_RE) + ")",
    });
    return;
  }

  let sessionMode = body.session === undefined || body.session === null ? "continue" : body.session;
  if (sessionMode !== "continue" && sessionMode !== "new") {
    if (typeof sessionMode !== "string" || !SESSION_RE.test(sessionMode)) {
      sendJson(res, 400, { error: "invalid session (must be \"continue\", \"new\", or an id matching " + String(SESSION_RE) + ")" });
      return;
    }
  }

  const wait = body.wait === undefined ? true : !!body.wait;
  const timeoutMs = Number(body.timeoutMs) > 0 ? Number(body.timeoutMs) : 600000;

  const repoKey = normForCompare(repoReal);
  const job = {
    id: newJobId(),
    status: "queued",
    repo: repoReal,
    // repoKey drives the mutex and stays REPO-level on purpose: labels give
    // separate memory, not parallel writes to one git working tree.
    repoKey: repoKey,
    label: label,
    sessionKey: sessionKeyFor(repoKey, label),
    prompt: prompt,
    model: model,
    sessionMode: sessionMode,
    createdAt: Date.now(),
    startedAt: null,
    finishedAt: null,
    text: null,
    sessionId: null,
    durMs: null,
    exit: null,
    isError: null,
    errorText: null,
    turns: 0,
    contextTokens: 0,
    rotateSuggested: false,
    cumulativeCostUsd: 0,
    child: null,
    waiters: [],
  };
  jobs.set(job.id, job);
  pendingQueue.push(job);
  log("job " + job.id + " queued repo=" + job.repo + " label=" + job.label + " wait=" + wait + " promptLen=" + prompt.length);
  schedule();

  if (!wait) {
    sendJson(res, 202, { jobId: job.id, status: "queued" });
    return;
  }

  const done = await waitForJob(job, timeoutMs);
  if (!done) {
    sendJson(res, 202, { jobId: job.id, status: job.status === "queued" ? "queued" : "running" });
    return;
  }
  sendJson(res, 200, publicJob(job));
}

async function handleRequest(req, res) {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;

  if (!authOk(req)) {
    sendJson(res, 401, { error: "unauthorized" });
    return;
  }

  if (req.method === "POST" && p === "/run") {
    await handleRun(req, res);
    return;
  }

  if (req.method === "GET" && p.startsWith("/job/")) {
    const id = p.slice("/job/".length);
    const job = jobs.get(id);
    if (!job) {
      sendJson(res, 404, { error: "unknown job id: " + id });
      return;
    }
    sendJson(res, 200, publicJob(job));
    return;
  }

  // Live view: every job the daemon still knows about, newest first, with the
  // recent activity feed for anything in flight.
  if (req.method === "GET" && p === "/jobs") {
    const list = [];
    for (const job of jobs.values()) {
      const live = job.status === "running" || job.status === "queued";
      list.push({
        jobId: job.id,
        status: job.status,
        repo: job.repo,
        label: job.label,
        model: job.model || null,
        startedAt: job.startedAt || null,
        elapsedMs: job.startedAt ? Date.now() - job.startedAt : num(job.durMs),
        durMs: num(job.durMs),
        toolCalls: num(job.toolCalls),
        contextTokens: live ? num(job.liveContextTokens) : num(job.contextTokens),
        promptHead: head(String(job.prompt || ""), 120),
        events: live ? (job.events || []).slice(-12) : [],
        lastEventAt: job.lastEventAt || null,
      });
    }
    list.sort(function (a, b) { return (b.startedAt || 0) - (a.startedAt || 0); });
    sendJson(res, 200, {
      machine: os.hostname(),
      now: Date.now(),
      activeJobs: activeCount,
      queuedJobs: pendingQueue.length,
      rotateWarnTokens: ROTATE_WARN_TOKENS,
      jobs: list,
    });
    return;
  }

  if (req.method === "GET" && p === "/sessions") {
    const list = Object.keys(sessions).map(function (key) {
      const rec = sessions[key];
      return {
        key: key,
        repo: rec.repo,
        label: rec.label,
        sessionId: rec.sessionId,
        branch: rec.branch,
        updated: rec.updated,
        turns: num(rec.turns),
        contextTokens: num(rec.contextTokens),
        cumulative: rec.cumulative || zeroCumulative(),
        rotateSuggested: rotateSuggestedFor(rec.contextTokens),
      };
    });
    list.sort(function (a, b) {
      return String(b.updated || "").localeCompare(String(a.updated || ""));
    });
    sendJson(res, 200, {
      machine: os.hostname(),
      rotateWarnTokens: ROTATE_WARN_TOKENS,
      sessions: list,
    });
    return;
  }

  if (req.method === "GET" && p === "/health") {
    sendJson(res, 200, {
      ok: true,
      machine: os.hostname(),
      platform: process.platform,
      claudeVersion: claudeVersion,
      uptime: Math.round(process.uptime()),
      activeJobs: activeCount,
      queuedJobs: pendingQueue.length,
    });
    return;
  }

  if (req.method === "POST" && p === "/reset") {
    let bodyRaw;
    try {
      bodyRaw = await readBody(req);
    } catch (e) {
      sendJson(res, e.message === "body too large" ? 413 : 400, { error: e.message });
      return;
    }
    let body;
    try {
      body = JSON.parse(bodyRaw || "{}");
    } catch (e) {
      sendJson(res, 400, { error: "invalid JSON body: " + e.message });
      return;
    }
    if (typeof body.repo !== "string" || body.repo.length === 0) {
      sendJson(res, 400, { error: "repo is required" });
      return;
    }
    const allLabels = !!body.allLabels;
    const label = body.label === undefined || body.label === null ? DEFAULT_LABEL : body.label;
    if (!allLabels && (typeof label !== "string" || !LABEL_RE.test(label))) {
      sendJson(res, 400, {
        error: "invalid label " + JSON.stringify(label) +
          ": must be 1-64 characters of letters, digits, dot, underscore or hyphen (" + String(LABEL_RE) + ")",
      });
      return;
    }
    const repoReal = realpathOrNull(body.repo) || path.resolve(body.repo);
    const repoKey = normForCompare(repoReal);
    let dropped = 0;
    for (const k of Object.keys(sessions)) {
      const match = allLabels
        ? repoKeyOfSessionKey(k) === repoKey
        : k === sessionKeyFor(repoKey, label);
      if (match) {
        delete sessions[k];
        dropped++;
      }
    }
    if (dropped) saveSessions();
    log("reset sessions for repo=" + repoReal + (allLabels ? " allLabels" : " label=" + label) + " dropped=" + dropped);
    sendJson(res, 200, { ok: true, dropped: dropped });
    return;
  }

  sendJson(res, 404, { error: "not found: " + req.method + " " + p });
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

process.on("uncaughtException", function (e) {
  log("FATAL uncaughtException: " + (e && e.stack ? e.stack : e));
  process.exit(1);
});
process.on("unhandledRejection", function (e) {
  log("FATAL unhandledRejection: " + (e && e.stack ? e.stack : e));
  process.exit(1);
});

async function main() {
  try { fs.mkdirSync(STATE_DIR, { recursive: true }); } catch (e) { /* ignore */ }

  resolveClaude();
  await probeClaudeVersion();
  const bindIp = resolveBind();

  const server = http.createServer(function (req, res) {
    handleRequest(req, res).catch(function (e) {
      log("request handler error: " + (e && e.stack ? e.stack : e));
      try {
        if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
        else res.end();
      } catch (e2) { /* ignore */ }
    });
  });

  server.on("error", function (e) {
    if (e && e.code === "EADDRINUSE") {
      log("FATAL: " + bindIp + ":" + PORT + " is already in use (EADDRINUSE). Is another daemon running? Stop it or change the port in " + CONFIG_PATH);
    } else {
      log("FATAL: server error: " + (e && e.stack ? e.stack : e));
    }
    process.exit(1);
  });

  server.listen(PORT, bindIp, function () {
    log("claude-bridge daemon listening on " + bindIp + ":" + PORT);
    log("platform=" + process.platform + " node=" + process.version + " machine=" + os.hostname());
    log("claudeVersion=" + claudeVersion);
    log("allowedRoots=" + JSON.stringify(ALLOWED_ROOTS));
    log("config=" + CONFIG_PATH + " stateDir=" + STATE_DIR);
    log("rotateWarnTokens=" + ROTATE_WARN_TOKENS + " sessionsVersion=" + SESSIONS_VERSION +
      " storedSessions=" + Object.keys(sessions).length);
  });
}

main();
