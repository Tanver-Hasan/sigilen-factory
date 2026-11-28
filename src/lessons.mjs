import { readJsonFile, writeJsonAtomic } from "./atomic-file.mjs";

const MAX_LESSONS_PER_REPO = 40;
const MAX_EVAL_HISTORY = 300;
const STALE_SINGLE_OCCURRENCE_MS = 30 * 24 * 60 * 60 * 1000;

const DOMAIN_PATTERNS = [
  { domain: "cloudflare-workers", re: /\b(?:worker|isolate|waitUntil|wrangler|durable\s*object|subrequest|queue|kv|r2)\b/i },
  { domain: "d1-migrations", re: /\b(?:d1|sqlite|migration|sql|schema|table|column)\b/i },
  { domain: "security-auth", re: /\b(?:tenant|oidc|jwks|jwt|ssrf|csrf|rbac|auth|token|secret|vault|signer)\b/i },
  { domain: "threat-model", re: /\b(?:threat[- ]model|threats\.json|register\.md)\b/i },
  { domain: "ci-gates", re: /\b(?:typecheck|lint|format|vitest|affected-test|ci-ensure|gate)\b/i },
  { domain: "ui-console", re: /\b(?:console|react|tsx|css|component|tailwind|dom)\b/i },
];

export function sanitizeLessonRule(raw) {
  return String(raw || "")
    .replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/\[(?:claude|antigravity|cursor|devin)\/[^\]]+\]\s*/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 280);
}

export function extractLessonMetadata(text = "", explicitPackages = []) {
  const pkgSet = new Set(
    (explicitPackages || []).map((p) => String(p || "").trim()).filter(Boolean)
  );
  const str = String(text || "");
  for (const m of str.matchAll(/\b(?:packages|apps)\/([a-z0-9._-]+)\b/gi)) {
    pkgSet.add(m[1].toLowerCase());
  }
  const domains = [];
  for (const { domain, re } of DOMAIN_PATTERNS) {
    if (re.test(str)) domains.push(domain);
  }
  return {
    packages: [...pkgSet],
    domains,
  };
}

function tokenizeRule(text) {
  return new Set(
    sanitizeLessonRule(text)
      .toLowerCase()
      .replace(/[^a-z0-9/_-]+/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3)
  );
}

export function ruleSimilarity(a, b) {
  const setA = tokenizeRule(a);
  const setB = tokenizeRule(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersect = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersect += 1;
  }
  const union = setA.size + setB.size - intersect;
  return union > 0 ? intersect / union : 0;
}

/**
 * Persistent Self-Learning Cross-Issue Lessons & Factory Evaluation Telemetry Store.
 * - Captures clean, ANSI-free, package- & domain-tagged lessons from Gate A, Gate B,
 *   Devin Review, GitHub Actions CI, and Post-Merge Deploys.
 * - Deduplicates & clusters near-duplicate defects into reusable engineering rules.
 * - Tracks full-lifecycle evals (shipped, blocked, approval, first-pass, per-model & per-tier).
 * - Surfaces graduation candidates ready to be encoded permanently into AGENTS.md.
 */
export class LessonsAndEvalsStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = this._load();
  }

  _load() {
    // A corrupt file is kept as <file>.corrupt-<time> instead of being overwritten by the next save.
    const parsed = readJsonFile(this.filePath, null) || {};
    return {
      lessons: parsed.lessons && typeof parsed.lessons === "object" ? parsed.lessons : {},
      evals: Array.isArray(parsed.evals) ? parsed.evals : [],
    };
  }

  /**
   * Pick up what other store instances wrote since this one was created. Each issue pipeline holds its own instance
   * for hours while other pipelines, PR Pilot and the nightly jobs write the same file; saving a stale copy would
   * drop their lessons and eval records. Every method that changes the store calls this first (the read, the change
   * and the save run without yielding, so within the factory process no update is lost).
   */
  _reload() {
    this.data = this._load();
  }

  _save() {
    writeJsonAtomic(this.filePath, this.data);
  }

  /**
   * @param {string} repoFull
   * @param {{ source?: string, rule: string, issueNumber?: number | null, packages?: string[] }} lesson
   */
  addLesson(repoFull, { source, rule, issueNumber = null, packages = [] }) {
    const cleanRule = sanitizeLessonRule(rule);
    if (!cleanRule || cleanRule.length < 12) return null;
    this._reload();
    if (!this.data.lessons[repoFull]) this.data.lessons[repoFull] = [];
    const list = this.data.lessons[repoFull];
    const meta = extractLessonMetadata(cleanRule, packages);
    const nowIso = new Date().toISOString();

    const key = cleanRule.toLowerCase();
    const existing = list.find(
      (l) =>
        sanitizeLessonRule(l.rule).toLowerCase() === key ||
        ruleSimilarity(l.rule, cleanRule) >= 0.55
    );
    if (existing) {
      existing.rule = sanitizeLessonRule(existing.rule);
      existing.count = (existing.count || 1) + 1;
      existing.lastSeenAt = nowIso;
      if (issueNumber) {
        existing.lastIssue = issueNumber;
        const seenIssues = new Set(Array.isArray(existing.issues) ? existing.issues : []);
        if (existing.lastIssue) seenIssues.add(existing.lastIssue);
        seenIssues.add(issueNumber);
        existing.issues = [...seenIssues].slice(-12);
      }
      existing.packages = [...new Set([...(existing.packages || []), ...meta.packages])];
      existing.domains = [...new Set([...(existing.domains || []), ...meta.domains])];
      this._save();
      return existing;
    }

    const entry = {
      id: `lsn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      source: String(source || "gate"),
      rule: cleanRule,
      count: 1,
      lastIssue: issueNumber,
      issues: issueNumber ? [issueNumber] : [],
      packages: meta.packages,
      domains: meta.domains,
      graduated: false,
      createdAt: nowIso,
      lastSeenAt: nowIso,
    };
    list.push(entry);
    if (list.length > MAX_LESSONS_PER_REPO) {
      list.sort((a, b) => (b.count || 1) - (a.count || 1));
      list.splice(MAX_LESSONS_PER_REPO);
    }
    this._save();
    return entry;
  }

  /**
   * Deterministic self-cleaning consolidation pass:
   * - Strips ANSI noise and reviewer tags from legacy lessons
   * - Backfills package & domain tags
   * - Merges near-duplicate rules (Jaccard >= 0.55)
   * - Decays stale single-occurrence lessons older than 30 days
   */
  consolidateLessons(repoFull, { nowMs = Date.now() } = {}) {
    this._reload();
    const rawList = this.data.lessons[repoFull] || [];
    const beforeCount = rawList.length;
    const merged = [];

    for (const item of rawList) {
      const clean = sanitizeLessonRule(item.rule);
      if (!clean || clean.length < 12) continue;
      const lastMs = Date.parse(item.lastSeenAt || item.createdAt || "") || nowMs;
      if ((item.count || 1) <= 1 && nowMs - lastMs > STALE_SINGLE_OCCURRENCE_MS) {
        continue;
      }
      const meta = extractLessonMetadata(clean, item.packages || []);
      const match = merged.find(
        (m) =>
          m.rule.toLowerCase() === clean.toLowerCase() ||
          ruleSimilarity(m.rule, clean) >= 0.55
      );
      if (match) {
        match.count = (match.count || 1) + (item.count || 1);
        if ((item.lastSeenAt || "") > (match.lastSeenAt || "")) {
          match.lastSeenAt = item.lastSeenAt;
          match.lastIssue = item.lastIssue || match.lastIssue;
        }
        const issueSet = new Set([
          ...(match.issues || []),
          ...(item.issues || []),
          ...(item.lastIssue ? [item.lastIssue] : []),
        ]);
        match.issues = [...issueSet].slice(-12);
        match.packages = [...new Set([...(match.packages || []), ...meta.packages])];
        match.domains = [...new Set([...(match.domains || []), ...meta.domains])];
      } else {
        const issueSet = new Set([
          ...(Array.isArray(item.issues) ? item.issues : []),
          ...(item.lastIssue ? [item.lastIssue] : []),
        ]);
        merged.push({
          ...item,
          rule: clean,
          count: item.count || 1,
          issues: [...issueSet].slice(-12),
          packages: meta.packages,
          domains: meta.domains,
          graduated: Boolean(item.graduated),
        });
      }
    }

    merged.sort(
      (a, b) =>
        (b.count || 1) - (a.count || 1) ||
        String(b.lastSeenAt || "").localeCompare(String(a.lastSeenAt || ""))
    );
    this.data.lessons[repoFull] = merged.slice(0, MAX_LESSONS_PER_REPO);
    this._save();
    return {
      beforeCount,
      afterCount: this.data.lessons[repoFull].length,
      removed: Math.max(0, beforeCount - this.data.lessons[repoFull].length),
      graduationCandidates: this.getGraduationCandidates(repoFull),
    };
  }

  getGraduationCandidates(repoFull, { minCount = 3 } = {}) {
    return (this.data.lessons[repoFull] || []).filter(
      (l) => !l.graduated && ((l.count || 1) >= minCount || (l.issues?.length || 0) >= minCount)
    );
  }

  /** @param {string | null} [repoFull] */
  listLessons(repoFull = null) {
    if (repoFull) return this.data.lessons[repoFull] || [];
    return this.data.lessons;
  }

  /**
   * Package- & domain-scoped memory retrieval:
   * Ranks lessons matching the target issue's packages/domains ahead of unrelated global rules.
   */
  formatLessonsPromptBlock(repoFull, { packages = [], domains = [], limit = 12 } = {}) {
    const list = this.listLessons(repoFull);
    if (!list.length) return "(No recorded repo lessons yet.)";

    const targetPkgs = new Set((packages || []).map((p) => String(p).toLowerCase()));
    const targetDomains = new Set((domains || []).map((d) => String(d).toLowerCase()));

    const scored = list.map((l) => {
      const meta =
        Array.isArray(l.packages) && Array.isArray(l.domains)
          ? { packages: l.packages, domains: l.domains }
          : extractLessonMetadata(l.rule);
      let score = Math.min(10, l.count || 1);
      for (const p of meta.packages) {
        if (targetPkgs.has(String(p).toLowerCase())) score += 20;
      }
      for (const d of meta.domains) {
        if (targetDomains.has(String(d).toLowerCase())) score += 8;
      }
      return { lesson: l, meta, score };
    });

    return scored
      .sort((a, b) => b.score - a.score || (b.lesson.count || 1) - (a.lesson.count || 1))
      .slice(0, limit)
      .map(({ lesson: l, meta }) => {
        const scopeTag = meta.packages.length > 0 ? `:${meta.packages.slice(0, 2).join(",")}` : "";
        return `- [${l.source}${scopeTag}${l.count > 1 ? ` x${l.count}` : ""}] ${sanitizeLessonRule(l.rule)}`;
      })
      .join("\n");
  }

  recordEvalRun({
    repo,
    issueNumber,
    outcome,
    driver = null,
    model = null,
    tier = "standard",
    packages = [],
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
      tier,
      packages: Array.isArray(packages) ? packages.slice(0, 6) : [],
      gateARetries,
      gateBCycles,
      gateBDefectsCaught,
      durationMs,
    };
    this._reload();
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
        blocked: 0,
        shipRatePct: 0,
        firstPassRatePct: 0,
        avgDurationSec: 0,
        totalGateBDefectsCaught: 0,
        byModel: [],
        recent: [],
      };
    }
    const isShippedOutcome = (o) => ["pr_open", "already_completed", "merged", "deployed"].includes(o);
    const shipped = runs.filter((r) => isShippedOutcome(r.outcome)).length;
    const blocked = runs.filter((r) => r.outcome === "blocked").length;
    const firstPass = runs.filter(
      (r) =>
        isShippedOutcome(r.outcome) &&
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
        blocked: 0,
        firstPass: 0,
        defectsCaught: 0,
        totalDurationMs: 0,
      };
      cur.runs += 1;
      const ok = isShippedOutcome(r.outcome);
      if (ok) cur.shipped += 1;
      if (r.outcome === "blocked") cur.blocked += 1;
      if (ok && (r.gateARetries || 0) === 0 && (r.gateBCycles || 1) <= 1) {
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
        blocked: m.blocked,
        shipRatePct: m.runs > 0 ? Math.round((m.shipped / m.runs) * 100) : 0,
        firstPassRatePct: m.runs > 0 ? Math.round((m.firstPass / m.runs) * 100) : 0,
        avgDurationSec: m.runs > 0 ? Math.round(m.totalDurationMs / m.runs / 1000) : 0,
        defectsCaught: m.defectsCaught,
      }))
      .sort((a, b) => b.shipRatePct - a.shipRatePct || b.firstPassRatePct - a.firstPassRatePct || b.runs - a.runs);

    return {
      totalRuns: total,
      shipped,
      blocked,
      shipRatePct: Math.round((shipped / total) * 100),
      firstPassRatePct: Math.round((firstPass / total) * 100),
      avgDurationSec: Math.round(avgDurationMs / 1000),
      totalGateBDefectsCaught: totalDefects,
      byModel,
      recent: runs.slice(-20).reverse(),
    };
  }
}
