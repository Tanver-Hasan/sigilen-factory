import fs from "node:fs";
import path from "node:path";

const REDACT_KEYS = /token|secret|password|authorization|cookie|api_key|apikey/i;
const TOKEN_PATTERN = /(gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,})/g;
const MAX_LOG_ENTRIES = 600;
const recentLogs = [];
const issueLogs = new Map();

/** The latest log events for one issue's pipeline (kept separately from the shared buffer). */
let issueLogSink = null;
/** Receives every issue-scoped log record (the app persists the important ones in the issue's event log). */
export function setIssueLogSink(fn) {
  issueLogSink = fn;
}

export function getIssueLogs(issue, limit = 400) {
  return (issueLogs.get(String(issue)) || []).slice(-Math.max(1, Math.min(Number(limit) || 400, 600)));
}

export function getRecentLogs(limit = 150) {
  const n = Math.max(1, Math.min(Number(limit) || 150, MAX_LOG_ENTRIES));
  return recentLogs.slice(-n);
}

export function clearRecentLogs() {
  recentLogs.length = 0;
}

// ---- Persistent log files (survive restarts and rebuilds; on the state volume) ----
// One JSON line per record in <dir>/factory-YYYY-MM-DD.jsonl, kept FACTORY_LOG_RETENTION_DAYS (14) days. Written
// synchronously, so the last lines before a crash are on disk when the cause is investigated.
let logDir = null;
let lastPruneDay = "";
export function setLogDirectory(dir) {
  logDir = dir || null;
  if (logDir) fs.mkdirSync(logDir, { recursive: true });
}
export function getLogDirectory() {
  return logDir;
}
function logFileFor(day) {
  return path.join(logDir, `factory-${day}.jsonl`);
}
function persist(line, day) {
  if (!logDir) return;
  try {
    fs.appendFileSync(logFileFor(day), `${line}\n`);
    if (lastPruneDay !== day) {
      lastPruneDay = day;
      const keepDays = Number(process.env.FACTORY_LOG_RETENTION_DAYS) || 14;
      const cutoff = new Date(Date.now() - keepDays * 86_400_000).toISOString().slice(0, 10);
      for (const f of fs.readdirSync(logDir)) {
        const m = /^factory-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
        if (m && m[1] < cutoff) fs.rmSync(path.join(logDir, f), { force: true });
      }
    }
  } catch {
    // logging must never take the factory down
  }
}

/**
 * Read persisted log records, newest last: filter by issue, minimum level, event (substring) and time; scans the last
 * `days` daily files (default 2) and returns at most `limit` matches.
 */
/** @param {{ issue?: string | number | null, level?: string | null, event?: string | null, since?: string | null, days?: number, limit?: number }} [opts] */
export function readLogs({ issue = null, level = null, event = null, since = null, days = 2, limit = 300 } = {}) {
  if (!logDir) return [];
  const order = { debug: 0, info: 1, warn: 2, error: 3 };
  const minLevel = level ? order[level] ?? 0 : 0;
  const sinceMs = since ? Date.parse(since) : 0;
  const out = [];
  for (let d = Math.max(1, Math.min(Number(days) || 2, 14)) - 1; d >= 0; d--) {
    const day = new Date(Date.now() - d * 86_400_000).toISOString().slice(0, 10);
    let text = "";
    try {
      text = fs.readFileSync(logFileFor(day), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (issue !== null && String(rec.issue) !== String(issue)) continue;
      if ((order[rec.level] ?? 0) < minLevel) continue;
      if (event && !String(rec.event || "").includes(event)) continue;
      if (sinceMs && Date.parse(rec.ts) < sinceMs) continue;
      out.push(rec);
    }
  }
  return out.slice(-Math.max(1, Math.min(Number(limit) || 300, 5000)));
}

/** Keep the tail of an agent run's output (redacted) for later debugging: <logDir>/agents/<issue>/<ts>-<role>-<driver>.log. */
/** @param {{ issue: string | number, role?: string, driver?: string | null, stdout?: string, stderr?: string, code?: number | null, stopDetail?: string }} opts */
export function saveAgentOutput({ issue, role, driver, stdout = "", stderr = "", code = null, stopDetail = "" }) {
  if (!logDir || issue === undefined || issue === null) return null;
  try {
    const dir = path.join(logDir, "agents", String(issue));
    fs.mkdirSync(dir, { recursive: true });
    const tail = (text, n) => String(text || "").slice(-n).replace(TOKEN_PATTERN, "[REDACTED]");
    const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${role || "agent"}-${driver || "cli"}.log`);
    fs.writeFileSync(file, `exit: ${code}${stopDetail ? ` · stopped: ${stopDetail}` : ""}\n\n=== stdout (tail) ===\n${tail(stdout, 192_000)}\n\n=== stderr (tail) ===\n${tail(stderr, 64_000)}\n`);
    const files = fs.readdirSync(dir).sort();
    for (const f of files.slice(0, Math.max(0, files.length - 30))) fs.rmSync(path.join(dir, f), { force: true });
    return file;
  } catch {
    return null;
  }
}

/** The saved agent output files for an issue, newest last, with the last `bytes` of each. */
export function readAgentOutputs(issue, { bytes = 4000, limit = 6 } = {}) {
  if (!logDir) return [];
  const dir = path.join(logDir, "agents", String(issue));
  try {
    return fs.readdirSync(dir).sort().slice(-limit).map((f) => ({ file: f, tail: fs.readFileSync(path.join(dir, f), "utf8").slice(-bytes) }));
  } catch {
    return [];
  }
}

function sanitizeValue(key, value) {
  if (typeof key === "string" && REDACT_KEYS.test(key)) {
    return "[REDACTED]";
  }
  if (typeof value === "string") {
    return value.replace(TOKEN_PATTERN, "[REDACTED]");
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue("", item));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeValue(k, v);
    }
    return out;
  }
  return value;
}

export function createLogger(baseFields = {}) {
  function emit(level, event, fields = {}) {
    const record = {
      ts: new Date().toISOString(),
      level,
      event,
      ...sanitizeValue("", baseFields),
      ...sanitizeValue("", fields),
    };
    recentLogs.push(record);
    // Per-issue history, so a busy factory cannot push one pipeline's events out of view.
    if (record.issue !== undefined && record.issue !== null) {
      const key = String(record.issue);
      let list = issueLogs.get(key);
      if (!list) {
        list = [];
        issueLogs.set(key, list);
        if (issueLogs.size > 60) issueLogs.delete(issueLogs.keys().next().value);
      }
      list.push(record);
      if (list.length > 600) list.splice(0, list.length - 600);
      try {
        issueLogSink?.(record);
      } catch {
        // never fatal
      }
    }
    if (recentLogs.length > MAX_LOG_ENTRIES) {
      recentLogs.splice(0, recentLogs.length - MAX_LOG_ENTRIES);
    }
    const line = JSON.stringify(record);
    persist(line, record.ts.slice(0, 10));
    if (level === "error" || level === "warn") {
      process.stderr.write(`${line}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  }

  return {
    fields: { ...baseFields },
    child(extra = {}) {
      return createLogger({ ...baseFields, ...extra });
    },
    info(event, fields) {
      emit("info", event, fields);
    },
    warn(event, fields) {
      emit("warn", event, fields);
    },
    error(event, fields) {
      emit("error", event, fields);
    },
    debug(event, fields) {
      if (process.env.FACTORY_LOG_LEVEL === "debug") {
        emit("debug", event, fields);
      }
    },
  };
}
