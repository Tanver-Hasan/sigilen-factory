import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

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
    `);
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
      return merged;
    });
    this.data.items[key] = next;
    return next;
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
      if (entry?.reason === "subscription_rate_limit") continue;
      if (!entry?.until || Date.parse(entry.until) <= nowMs) {
        delete this.data.driverCooldowns[name];
        const health = this.data.driverHealth?.[name];
        if (health && (health.status === "rate_limited" || health.status === "auth_error")) {
          this.data.driverHealth[name] = {
            ...health,
            status: "ready",
            detail: "Cooldown expired — ready",
            checkedAt: new Date(nowMs).toISOString(),
          };
        }
        expired.push(name);
      }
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
