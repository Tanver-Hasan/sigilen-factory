import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * This process's identity for issue leases: host, pid and a per-start id. The start id tells a restarted process
 * (same host, often the same pid in a container) apart from the one that died holding the lease.
 */
export const LEASE_HOLDER = `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString("hex")}`;

/** True when a process with this pid exists on this machine. */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/**
 * @typedef {{ status?: string, detail?: string, cooldownUntil?: string, checkedAt?: string, model?: string | null, durationMs?: number }} DriverHealth
 * @typedef {{ until: string, reason?: string, updatedAt?: string }} DriverCooldown
 * @typedef {Record<string, any>} FactoryItem
 * @typedef {{ version: number, driverCooldowns: Record<string, DriverCooldown>, driverHealth: Record<string, DriverHealth>, items: Record<string, FactoryItem> }} FactoryStateData
 */

/** @type {FactoryStateData} */
const EMPTY_STATE = {
  version: 1,
  driverCooldowns: {},
  driverHealth: {},
  items: {},
};

const sharedStores = new Map();
const META_KEYS = ["version", "driverCooldowns", "driverHealth"];

/**
 * SQLite file for a configured state path: `state.json` becomes `state.db` next to it (the JSON
 * file is imported once, then kept as `state.json.migrated`). Any other path is used as-is.
 * @param {string} filePath
 */
export function resolveStateDbPath(filePath) {
  return /\.json$/i.test(filePath) ? filePath.replace(/\.json$/i, ".db") : filePath;
}

/**
 * Process-wide store for a state path. In-process writers (HTTP routes, Flue tools, crons) share
 * one instance and its cache; other processes (the CLI) see each other's commits via SQLite.
 * @param {string} filePath
 * @returns {StateStore}
 */
export function openStateStore(filePath) {
  const key = path.resolve(filePath);
  let store = sharedStores.get(key);
  if (!store) {
    store = new StateStore(filePath);
    sharedStores.set(key, store);
  }
  return store;
}

/**
 * Factory state in SQLite (WAL, synchronous=FULL): one row per tracked issue plus driver
 * cooldown/health metadata. `data` is an in-memory cache of the database that reloads when
 * another connection commits, so reads stay synchronous and cheap.
 */
export class StateStore {
  /** @param {string} filePath */
  constructor(filePath) {
    this.filePath = filePath;
    this.dbPath = resolveStateDbPath(filePath);
    fs.mkdirSync(path.dirname(path.resolve(this.dbPath)), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 10000;
      CREATE TABLE IF NOT EXISTS items (
        key TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        issue_number INTEGER NOT NULL,
        stage TEXT,
        updated_at TEXT,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS items_stage ON items (stage);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS webhook_deliveries (id TEXT PRIMARY KEY, received_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS issue_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repo TEXT NOT NULL,
        issue_number INTEGER NOT NULL,
        at TEXT NOT NULL,
        type TEXT NOT NULL,
        data TEXT
      );
      CREATE INDEX IF NOT EXISTS issue_events_issue ON issue_events (repo, issue_number, id);
      CREATE TABLE IF NOT EXISTS issue_leases (key TEXT PRIMARY KEY, holder TEXT NOT NULL, expires_at TEXT NOT NULL);
    `);
    this.eventSql = {
      insert: this.db.prepare("INSERT INTO issue_events (repo, issue_number, at, type, data) VALUES (?, ?, ?, ?, ?)"),
      list: this.db.prepare("SELECT at, type, data FROM issue_events WHERE repo = ? AND issue_number = ? ORDER BY id DESC LIMIT ?"),
      prune: this.db.prepare("DELETE FROM issue_events WHERE at < ?"),
    };
    this.sql = {
      getItem: this.db.prepare("SELECT data FROM items WHERE key = ?"),
      allItems: this.db.prepare("SELECT key, data FROM items"),
      writeItem: this.db.prepare(`
        INSERT INTO items (key, repo, issue_number, stage, updated_at, data) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (key) DO UPDATE SET repo = excluded.repo, issue_number = excluded.issue_number,
          stage = excluded.stage, updated_at = excluded.updated_at, data = excluded.data`),
      deleteItem: this.db.prepare("DELETE FROM items WHERE key = ?"),
      allMeta: this.db.prepare("SELECT key, value FROM meta"),
      getMeta: this.db.prepare("SELECT value FROM meta WHERE key = ?"),
      writeMeta: this.db.prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value"
      ),
      insertDelivery: this.db.prepare("INSERT OR IGNORE INTO webhook_deliveries (id, received_at) VALUES (?, ?)"),
      pruneDeliveries: this.db.prepare("DELETE FROM webhook_deliveries WHERE received_at < ?"),
      dataVersion: this.db.prepare("PRAGMA data_version"),
    };
    this._importLegacyJson();
    /** @type {FactoryStateData} */
    this.data = this._readAll();
    this._dataVersion = this._currentDataVersion();
  }

  _currentDataVersion() {
    return Number(this.sql.dataVersion.get()?.data_version ?? 0);
  }

  /** Reload the cache when another connection (e.g. the CLI process) has committed changes. */
  _refresh() {
    const version = this._currentDataVersion();
    if (version === this._dataVersion) return;
    this.data = this._readAll();
    this._dataVersion = version;
  }

  /** @returns {FactoryStateData} */
  _readAll() {
    const data = structuredClone(EMPTY_STATE);
    for (const row of this.sql.allMeta.all()) {
      if (META_KEYS.includes(String(row.key))) data[String(row.key)] = JSON.parse(String(row.value));
    }
    for (const row of this.sql.allItems.all()) data.items[String(row.key)] = JSON.parse(String(row.data));
    return data;
  }

  /** @template T @param {() => T} fn @returns {T} */
  _transaction(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  _writeItem(key, item) {
    const [repo, issue] = key.split("#");
    this.sql.writeItem.run(
      key,
      String(item.repo ?? repo),
      Number(item.issueNumber ?? issue) || 0,
      item.stage ?? null,
      item.updatedAt ?? null,
      JSON.stringify(item)
    );
  }

  /** One-time import of the pre-SQLite JSON state file. */
  _importLegacyJson() {
    if (this.dbPath === this.filePath || !fs.existsSync(this.filePath)) return;
    if (this.sql.getMeta.get("legacy_import")) return;
    let legacy = null;
    try {
      legacy = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
    } catch {
      // Never lose unreadable state: keep a copy for recovery and start empty.
      try {
        fs.copyFileSync(this.filePath, `${this.filePath}.corrupt-${Date.now()}`);
      } catch {
        // Best effort only
      }
    }
    this._transaction(() => {
      if (legacy && typeof legacy === "object") {
        for (const key of META_KEYS) {
          if (legacy[key] !== undefined) this.sql.writeMeta.run(key, JSON.stringify(legacy[key]));
        }
        for (const [key, item] of Object.entries(legacy.items || {})) this._writeItem(key, item);
      }
      this.sql.writeMeta.run("legacy_import", JSON.stringify({ from: this.filePath, at: new Date().toISOString(), ok: Boolean(legacy) }));
    });
    try {
      fs.renameSync(this.filePath, `${this.filePath}.migrated`);
    } catch {
      // The import is recorded in the database, so a leftover JSON file is never re-read.
    }
  }

  /**
   * Persist driver cooldown/health metadata from the cache (callers may mutate `data.driverHealth`
   * or `data.driverCooldowns` directly and then call save()). Items are written row by row.
   */
  save() {
    this._transaction(() => {
      for (const key of META_KEYS) this.sql.writeMeta.run(key, JSON.stringify(this.data[key] ?? EMPTY_STATE[key]));
    });
  }

  itemKey(repoFull, issueNumber) {
    return `${repoFull}#${issueNumber}`;
  }

  getItem(repoFull, issueNumber) {
    this._refresh();
    return this.data.items[this.itemKey(repoFull, issueNumber)] ?? null;
  }

  upsertItem(repoFull, issueNumber, patch) {
    const key = this.itemKey(repoFull, issueNumber);
    const next = this._transaction(() => {
      // Merge against the committed row, not a possibly stale cache, so concurrent writers
      // (server + CLI) never drop each other's fields.
      const row = this.sql.getItem.get(key);
      const prev = row
        ? JSON.parse(String(row.data))
        : {
            repo: repoFull,
            issueNumber,
            stage: "new",
            fixRetries: 0,
            verifyCycles: 0,
            prNumber: null,
            branch: null,
            worktreePath: null,
            createdAt: new Date().toISOString(),
          };
      const merged = { ...prev, ...patch, updatedAt: new Date().toISOString() };
      this._writeItem(key, merged);
      // Every stage transition goes into the issue's durable event log (the timeline survives restarts).
      if (patch.stage && patch.stage !== prev.stage) {
        this.eventSql.insert.run(repoFull, Number(issueNumber), merged.updatedAt, "stage", JSON.stringify({ from: prev.stage, to: patch.stage, ...(merged.reason ? { reason: String(merged.reason).slice(0, 400) } : {}) }));
      }
      return merged;
    });
    this.data.items[key] = next;
    return next;
  }

  /**
   * Lease an issue for one worker (another process or machine sharing this database sees it as taken until it is
   * released or expires). Returns true when this holder now has it.
   */
  acquireLease(repoFull, issueNumber, holder, ttlMs = 2 * 3_600_000) {
    const key = this.itemKey(repoFull, issueNumber);
    return this._transaction(() => {
      const row = this.db.prepare("SELECT holder, expires_at FROM issue_leases WHERE key = ?").get(key);
      if (row && row.holder !== holder && Date.parse(String(row.expires_at)) > Date.now()) return false;
      this.db.prepare("INSERT INTO issue_leases (key, holder, expires_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at").run(key, holder, new Date(Date.now() + ttlMs).toISOString());
      return true;
    });
  }

  /** The holder of an unexpired lease on the issue, or null (another run is working on it). */
  leaseHolder(repoFull, issueNumber, nowMs = Date.now()) {
    const row = this.db.prepare("SELECT holder, expires_at FROM issue_leases WHERE key = ?").get(this.itemKey(repoFull, issueNumber));
    return row && Date.parse(String(row.expires_at)) > nowMs ? String(row.holder) : null;
  }

  releaseLease(repoFull, issueNumber, holder) {
    this.db.prepare("DELETE FROM issue_leases WHERE key = ? AND holder = ?").run(this.itemKey(repoFull, issueNumber), holder);
  }

  /**
   * Drop issue leases left by a previous process (a crash or restart never runs releaseLease). Without this,
   * acquireLease and runIssue refuse the issue for up to ttlMs (2h): pipelines exit as already_running and the UI
   * card flashes then disappears.
   *
   * With `self` (this process's LEASE_HOLDER) a lease is kept only when this process holds it, or when another
   * process that is still alive on this host does (a CLI run next to the server). Leases of a dead pid, of an earlier
   * start of this pid (a restarted container reuses pids) and of other hosts (a recreated container gets a new
   * hostname; the compose setup has one factory per database) are dropped.
   *
   * A plain string keeps the old meaning: keep only holders that start with it. No argument drops every lease.
   * @param {string | { self: string, host?: string, isAlive?: (pid: number) => boolean }} [current]
   */
  clearOrphanLeases(current = "") {
    if (!current) return Number(this.db.prepare("DELETE FROM issue_leases").run().changes || 0);
    const keep =
      typeof current === "string"
        ? (holder) => holder.startsWith(current)
        : (holder) => {
            if (holder === current.self) return true;
            const [host, pid] = holder.split(":");
            if (host !== (current.host ?? os.hostname())) return false;
            if (Number(pid) === process.pid) return false; // an earlier start of this pid
            return (current.isAlive ?? pidAlive)(Number(pid));
          };
    return this._transaction(() => {
      let cleared = 0;
      for (const row of this.db.prepare("SELECT key, holder FROM issue_leases").all()) {
        if (keep(String(row.holder || ""))) continue;
        this.db.prepare("DELETE FROM issue_leases WHERE key = ? AND holder = ?").run(row.key, row.holder);
        cleared++;
      }
      return cleared;
    });
  }

  /** Append one event to an issue's durable log (stage changes are recorded automatically). */
  recordEvent(repoFull, issueNumber, type, data = {}) {
    try {
      this.eventSql.insert.run(repoFull, Number(issueNumber), new Date().toISOString(), String(type), JSON.stringify(data ?? {}));
    } catch {
      // never fatal
    }
  }

  /** An issue's events, oldest first. */
  listEvents(repoFull, issueNumber, limit = 300) {
    return this.eventSql.list
      .all(repoFull, Number(issueNumber), limit)
      .reverse()
      .map((r) => ({ at: String(r.at), type: String(r.type), data: JSON.parse(String(r.data || "{}")) }));
  }

  /** Drop events older than `days` (default 90). */
  pruneEvents(days = 90) {
    this.eventSql.prune.run(new Date(Date.now() - days * 86_400_000).toISOString());
  }

  /**
   * Record the first time an item reached a pipeline milestone (see src/lead-time.mjs).
   * @param {string} repoFull
   * @param {number} issueNumber
   * @param {string} milestone
   */
  markStage(repoFull, issueNumber, milestone, atIso = new Date().toISOString()) {
    const item = this.getItem(repoFull, issueNumber);
    if (item?.timeline?.[milestone]) return item;
    return this.upsertItem(repoFull, issueNumber, { timeline: { ...(item?.timeline || {}), [milestone]: atIso } });
  }

  setDriverCooldown(driverName, untilIso, reason) {
    this._refresh();
    this.data.driverCooldowns[driverName] = {
      until: untilIso,
      reason,
      updatedAt: new Date().toISOString(),
    };
    this.save();
  }

  /**
   * End cooldown for the named drivers so the next pass can use them.
   * A rate-limit or auth health flag on the same store is cleared with the cooldown.
   */
  clearDriverCooldowns(driverNames) {
    this._refresh();
    if (!this.data.driverCooldowns) this.data.driverCooldowns = {};
    const cleared = [];
    for (const name of driverNames) {
      if (!this.data.driverCooldowns[name]) continue;
      delete this.data.driverCooldowns[name];
      const health = this.data.driverHealth?.[name];
      if (health && (health.status === "rate_limited" || health.status === "auth_error")) {
        this.data.driverHealth[name] = {
          ...health,
          status: "ready",
          detail: "Cooldown ended manually",
          checkedAt: new Date().toISOString(),
        };
      }
      cleared.push(name);
    }
    if (cleared.length > 0) this.save();
    return cleared;
  }

  pruneExpiredCooldowns(nowMs = Date.now()) {
    this._refresh();
    if (!this.data.driverCooldowns) return [];
    const expired = [];
    for (const [name, entry] of Object.entries(this.data.driverCooldowns)) {
      // Keep the entry while `until` is still in the future (including subscription caps).
      // Once `until` passes, drop it so a later probe can re-admit the CLI.
      if (entry?.until && Date.parse(entry.until) > nowMs) continue;
      delete this.data.driverCooldowns[name];
      // Do not flip rate_limited/auth_error to ready here — a probe or successful run must confirm.
      expired.push(name);
    }
    if (expired.length > 0) this.save();
    return expired;
  }

  isDriverCoolingDown(driverName, nowMs = Date.now()) {
    this._refresh();
    const entry = this.data.driverCooldowns[driverName];
    if (!entry?.until) return false;
    return Date.parse(entry.until) > nowMs;
  }

  getDriverCooldownRemainingMs(driverName, nowMs = Date.now()) {
    this._refresh();
    const entry = this.data.driverCooldowns[driverName];
    if (!entry?.until) return 0;
    return Math.max(0, Date.parse(entry.until) - nowMs);
  }

  listItems() {
    this._refresh();
    return Object.values(this.data.items);
  }

  resetItem(repoFull, issueNumber) {
    const key = this.itemKey(repoFull, issueNumber);
    this.sql.deleteItem.run(key);
    delete this.data.items[key];
  }

  /**
   * Record a GitHub webhook delivery ID; false when it was already handled. Persisted, so a
   * redelivery after a restart is still recognised. Entries older than 7 days are pruned.
   * @param {string} deliveryId
   */
  rememberWebhookDelivery(deliveryId) {
    const now = new Date();
    this.sql.pruneDeliveries.run(new Date(now.getTime() - 7 * 86_400_000).toISOString());
    return Number(this.sql.insertDelivery.run(deliveryId, now.toISOString()).changes) > 0;
  }

  close() {
    this.db.close();
  }
}
