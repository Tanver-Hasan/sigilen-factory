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
