import fs from "node:fs";
import path from "node:path";

const MAX_LESSONS_PER_REPO = 25;
const MAX_EVAL_HISTORY = 200;

/**
 * Persistent Cross-Issue Lessons & Factory Evaluation Telemetry Store.
 * Stores distilled lessons from Gate A / Gate B / Devin defects per repository
 * and tracks factory eval metrics (first-pass rate, rework rate, Gate B catch rate, durations).
 */
export class LessonsAndEvalsStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
        return {
          lessons: parsed.lessons && typeof parsed.lessons === "object" ? parsed.lessons : {},
          evals: Array.isArray(parsed.evals) ? parsed.evals : [],
        };
      }
    } catch {
      // Fall back to empty store on corrupt file
    }
    return { lessons: {}, evals: [] };
  }

  _save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, this.filePath);
  }

  addLesson(repoFull, { source, rule, issueNumber = null }) {
    const cleanRule = String(rule || "").replace(/\s+/g, " ").trim().slice(0, 260);
    if (!cleanRule) return null;
    if (!this.data.lessons[repoFull]) this.data.lessons[repoFull] = [];
    const list = this.data.lessons[repoFull];

    const key = cleanRule.toLowerCase();
    const existing = list.find((l) => l.rule.toLowerCase() === key);
    if (existing) {
      existing.count = (existing.count || 1) + 1;
      existing.lastSeenAt = new Date().toISOString();
      if (issueNumber) existing.lastIssue = issueNumber;
      this._save();
      return existing;
    }

    const entry = {
      id: `lsn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      source: String(source || "gate"),
      rule: cleanRule,
      count: 1,
      lastIssue: issueNumber,
      createdAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    };
    list.push(entry);
    if (list.length > MAX_LESSONS_PER_REPO) {
      list.sort((a, b) => (b.count || 1) - (a.count || 1));
      list.splice(MAX_LESSONS_PER_REPO);
    }
    this._save();
    return entry;
  }

  listLessons(repoFull = null) {
    if (repoFull) return this.data.lessons[repoFull] || [];
    return this.data.lessons;
  }

  formatLessonsPromptBlock(repoFull) {
    const list = this.listLessons(repoFull);
    if (!list.length) return "(No recorded repo lessons yet.)";
    return list
      .slice()
      .sort((a, b) => (b.count || 1) - (a.count || 1))
      .slice(0, 12)
      .map((l) => `- [${l.source}${l.count > 1 ? ` x${l.count}` : ""}] ${l.rule}`)
      .join("\n");
  }

  recordEvalRun({
    repo,
    issueNumber,
    outcome,
    driver = null,
    model = null,
    gateARetries = 0,
    gateBCycles = 1,
    gateBDefectsCaught = 0,
    durationMs = 0,
  }) {
    const entry = {
      ts: new Date().toISOString(),
      repo,
      issueNumber,
      outcome,
      driver,
      model,
      gateARetries,
      gateBCycles,
      gateBDefectsCaught,
      durationMs,
    };
    this.data.evals.push(entry);
    if (this.data.evals.length > MAX_EVAL_HISTORY) {
      this.data.evals.splice(0, this.data.evals.length - MAX_EVAL_HISTORY);
    }
    this._save();
    return entry;
  }

  getEvalSummary() {
    const runs = this.data.evals;
    const total = runs.length;
    if (total === 0) {
      return {
        totalRuns: 0,
        shipped: 0,
        firstPassRatePct: 0,
        avgDurationSec: 0,
        totalGateBDefectsCaught: 0,
        byModel: [],
        recent: [],
      };
    }
    const shipped = runs.filter((r) => ["pr_open", "already_completed", "deployed"].includes(r.outcome)).length;
    const firstPass = runs.filter(
      (r) =>
        ["pr_open", "already_completed", "deployed"].includes(r.outcome) &&
        (r.gateARetries || 0) === 0 &&
        (r.gateBCycles || 1) <= 1
    ).length;
    const avgDurationMs = runs.reduce((acc, r) => acc + (Number(r.durationMs) || 0), 0) / total;
    const totalDefects = runs.reduce((acc, r) => acc + (Number(r.gateBDefectsCaught) || 0), 0);

    // Per-Model Eval Scorecards (driver/model breakdown for empirical routing)
    const modelMap = new Map();
    for (const r of runs) {
      const key = `${r.driver || "unknown"}/${r.model || "default"}`;
      const cur = modelMap.get(key) || {
        key,
        driver: r.driver || "unknown",
        model: r.model || "default",
        runs: 0,
        shipped: 0,
        firstPass: 0,
        defectsCaught: 0,
        totalDurationMs: 0,
      };
      cur.runs += 1;
      const isShipped = ["pr_open", "already_completed", "deployed"].includes(r.outcome);
      if (isShipped) cur.shipped += 1;
      if (isShipped && (r.gateARetries || 0) === 0 && (r.gateBCycles || 1) <= 1) {
        cur.firstPass += 1;
      }
      cur.defectsCaught += Number(r.gateBDefectsCaught) || 0;
      cur.totalDurationMs += Number(r.durationMs) || 0;
      modelMap.set(key, cur);
    }

    const byModel = [...modelMap.values()]
      .map((m) => ({
        key: m.key,
        driver: m.driver,
        model: m.model,
        runs: m.runs,
        shipped: m.shipped,
        firstPassRatePct: m.runs > 0 ? Math.round((m.firstPass / m.runs) * 100) : 0,
        avgDurationSec: m.runs > 0 ? Math.round(m.totalDurationMs / m.runs / 1000) : 0,
        defectsCaught: m.defectsCaught,
      }))
      .sort((a, b) => b.firstPassRatePct - a.firstPassRatePct || b.runs - a.runs);

    return {
      totalRuns: total,
      shipped,
      firstPassRatePct: Math.round((firstPass / total) * 100),
      avgDurationSec: Math.round(avgDurationMs / 1000),
      totalGateBDefectsCaught: totalDefects,
      byModel,
      recent: runs.slice(-20).reverse(),
    };
  }
}

