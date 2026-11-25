import fs from "node:fs";
import path from "node:path";

const EMPTY_STATE = {
  version: 1,
  driverCooldowns: {},
  items: {},
};

export class StateStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = this._load();
  }

  _load() {
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      return {
        version: 1,
        driverCooldowns: parsed.driverCooldowns ?? {},
        items: parsed.items ?? {},
      };
    } catch {
      return structuredClone(EMPTY_STATE);
    }
  }

  save() {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  itemKey(repoFull, issueNumber) {
    return `${repoFull}#${issueNumber}`;
  }

  getItem(repoFull, issueNumber) {
    return this.data.items[this.itemKey(repoFull, issueNumber)] ?? null;
  }

  upsertItem(repoFull, issueNumber, patch) {
    const key = this.itemKey(repoFull, issueNumber);
    const prev = this.data.items[key] ?? {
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
    this.data.items[key] = {
      ...prev,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.save();
    return this.data.items[key];
  }

  setDriverCooldown(driverName, untilIso, reason) {
    this.data.driverCooldowns[driverName] = {
      until: untilIso,
      reason,
      updatedAt: new Date().toISOString(),
    };
    this.save();
  }

  isDriverCoolingDown(driverName, nowMs = Date.now()) {
    const entry = this.data.driverCooldowns[driverName];
    if (!entry?.until) return false;
    return Date.parse(entry.until) > nowMs;
  }

  getDriverCooldownRemainingMs(driverName, nowMs = Date.now()) {
    const entry = this.data.driverCooldowns[driverName];
    if (!entry?.until) return 0;
    return Math.max(0, Date.parse(entry.until) - nowMs);
  }

  listItems() {
    return Object.values(this.data.items);
  }

  resetItem(repoFull, issueNumber) {
    delete this.data.items[this.itemKey(repoFull, issueNumber)];
    this.save();
  }
}
