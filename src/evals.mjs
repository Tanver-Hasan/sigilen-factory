import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

/**
 * Eval attempts: one row per attempt at an issue (in state.db), updated through its lifecycle
 * (in_progress → pr_open → merged → deployed, or blocked / closed_unmerged / already_completed),
 * plus post-merge quality (reverts, follow-up fixes), per-role attribution, cost and transcripts.
 */

const TERMINAL = new Set(["blocked", "closed_unmerged", "deployed", "already_completed"]);
const SHIPPED = new Set(["merged", "deployed"]);
const DECIDED = new Set(["merged", "deployed", "closed_unmerged", "blocked"]);
const schemaReady = new WeakSet();

/** The eval tables live in the factory's state database (state.db). */
export function evalDb(state) {
  return db(state);
}

function db(state) {
  if (!schemaReady.has(state)) {
    state.db.exec(`
      CREATE TABLE IF NOT EXISTS eval_attempts (
        id TEXT PRIMARY KEY, repo TEXT NOT NULL, issue_number INTEGER NOT NULL,
        started_at TEXT NOT NULL, updated_at TEXT NOT NULL, outcome TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS eval_attempts_issue ON eval_attempts (repo, issue_number, started_at);
      CREATE TABLE IF NOT EXISTS regression_tasks (id TEXT PRIMARY KEY, repo TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS regression_runs (id TEXT PRIMARY KEY, task TEXT NOT NULL, started_at TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS plans (id TEXT PRIMARY KEY, repo TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL);
    `);
    schemaReady.add(state);
  }
  return state.db;
}

function rowToAttempt(row) {
  return row ? { id: row.id, repo: row.repo, issueNumber: row.issue_number, startedAt: row.started_at, updatedAt: row.updated_at, outcome: row.outcome, ...JSON.parse(String(row.data)) } : null;
}

function latestRow(state, repo, issueNumber) {
  return db(state).prepare("SELECT * FROM eval_attempts WHERE repo = ? AND issue_number = ? ORDER BY started_at DESC LIMIT 1").get(repo, issueNumber);
}

function writeAttempt(state, attempt) {
  const { id, repo, issueNumber, startedAt, outcome, updatedAt: _u, ...data } = attempt;
  db(state)
    .prepare(`INSERT INTO eval_attempts (id, repo, issue_number, started_at, updated_at, outcome, data) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET updated_at = excluded.updated_at, outcome = excluded.outcome, data = excluded.data`)
    .run(id, repo, issueNumber, startedAt, new Date().toISOString(), outcome, JSON.stringify(data));
}

/** Start (or resume, when the latest attempt is still open) the attempt for an issue. */
export function beginAttempt(state, repo, issueNumber, { tier = "standard", packages = [], title = "" } = {}) {
  const current = rowToAttempt(latestRow(state, repo, issueNumber));
  if (current && !TERMINAL.has(current.outcome) && current.outcome !== "merged") return current;
  const attempt = {
    id: `${repo}#${issueNumber}#${Date.now().toString(36)}`,
    repo,
    issueNumber,
    startedAt: new Date().toISOString(),
    outcome: "in_progress",
    title: String(title).slice(0, 200),
    tier,
    packages: packages.slice(0, 6),
    roles: { implementer: null, fixers: [], verifier: [] },
    verdicts: [],
    gateARetries: 0,
    gateBCycles: 0,
    gateBDefects: 0,
    rateLimitPauses: 0,
    lessonsInjected: 0,
    usage: { runs: 0, runsWithUsage: 0, turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0 },
  };
  writeAttempt(state, attempt);
  return attempt;
}

/** Mutate the latest attempt for an issue (no-op when there is none). */
export function updateAttempt(state, repo, issueNumber, fn) {
  if (!state?.db) return null;
  const attempt = rowToAttempt(latestRow(state, repo, issueNumber));
  if (!attempt) return null;
  fn(attempt);
  writeAttempt(state, attempt);
  return attempt;
}

/** Patch a specific attempt (e.g. an older attempt for an issue that was re-attempted since). */
export function updateAttemptById(state, id, patch) {
  const attempt = rowToAttempt(db(state).prepare("SELECT * FROM eval_attempts WHERE id = ?").get(id));
  if (!attempt) return null;
  Object.assign(attempt, patch);
  writeAttempt(state, attempt);
  return attempt;
}

export function setOutcome(state, repo, issueNumber, outcome, patch = {}) {
  // Every block records why: a factory failure (loop, paused CLIs, infrastructure) or a code failure (gates, review,
  // deploy). Model scores count code failures only, so a paused CLI does not make another model look bad.
  const extra = outcome === "blocked" ? classifyBlock(patch.blockedReason || "") : {};
  return updateAttempt(state, repo, issueNumber, (a) => Object.assign(a, patch, extra, { outcome }));
}

/** Why a run blocked: { blockClass: factory | code | owner | unknown, blockKind }. */
export function classifyBlock(reason) {
  const r = String(reason || "");
  const rules = [
    ["factory", "loop", /same tool call kept repeating|\bloop(ed|ing)?\b/i],
    ["factory", "cli_paused", /rate.?limit|cooling down|paused|every (implementer )?cli|usage limit|credits/i],
    ["factory", "infra", /infrastructure problem|docker|expired login|login (expired|failed)|missing cli|no space left/i],
    ["factory", "verifier_malformed", /returned malformed output/i],
    ["factory", "worktree", /worktree (is )?missing|checkpoint restore failed/i],
    ["owner", "owner_decision", /looks like a secret|decision needed|needs your decision|owner decision/i],
    ["code", "wiring", /wiring-check|not wired into production/i],
    ["code", "ui_coverage", /ui-coverage|touches no ui package/i],
    ["code", "gate_a", /gate a failed/i],
    ["code", "security", /security gate|security finding/i],
    ["code", "gate_b", /independent verifier rejected|gate b/i],
    ["code", "deploy", /deploy/i],
  ];
  for (const [blockClass, blockKind, re] of rules) if (re.test(r)) return { blockClass, blockKind };
  return { blockClass: "unknown", blockKind: "unknown" };
}

/** A block the code did not cause (the factory's own failure): left out of model scores. */
/** An attempt's block class and kind; attempts recorded before blocks were classified are classified from their reason. */
export const blockOf = (a) => (a.blockClass ? { blockClass: a.blockClass, blockKind: a.blockKind || "unknown" } : a.blockedReason ? classifyBlock(a.blockedReason) : { blockClass: null, blockKind: null });
export const isFactoryBlock = (a) => a.outcome === "blocked" && blockOf(a).blockClass === "factory";

/** Record one agent CLI run against the issue's attempt (called for every invokeAgent run). */
export function recordAgentRun(state, repo, issueNumber, { role, driver, model, ok, usage = null }) {
  return updateAttempt(state, repo, issueNumber, (a) => {
    const entry = { driver, model: model || null, ok: Boolean(ok), at: new Date().toISOString() };
    if (role === "implementer") {
      if (ok || !a.roles.implementer) a.roles.implementer = entry;
    } else if (role === "fixer") a.roles.fixers.push(entry);
    else if (role === "verifier") a.roles.verifier.push(entry);
    a.usage.runs += 1;
    if (usage) {
      a.usage.runsWithUsage += 1;
      a.usage.turns += Number(usage.turns) || 0;
      a.usage.inputTokens += Number(usage.inputTokens) || 0;
      a.usage.outputTokens += Number(usage.outputTokens) || 0;
      a.usage.cacheReadTokens += Number(usage.cacheReadTokens) || 0;
      a.usage.costUsd += Number(usage.costUsd) || 0;
    }
  });
}

/** @param {any} state @param {{ repo?: string | null, limit?: number }} [options] */
export function listAttempts(state, { repo = null, limit = 1000 } = {}) {
  const rows = repo
    ? db(state).prepare("SELECT * FROM eval_attempts WHERE repo = ? ORDER BY started_at DESC LIMIT ?").all(repo, limit)
    : db(state).prepare("SELECT * FROM eval_attempts ORDER BY started_at DESC LIMIT ?").all(limit);
  return rows.map(rowToAttempt);
}

/** Wilson score interval (95%) for a proportion: honest bounds for small samples. */
export function wilson(successes, n, z = 1.96) {
  if (!n) return { rate: null, lo: null, hi: null, n: 0 };
  const p = successes / n;
  const denom = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  const pct = (x) => Math.round(x * 1000) / 10;
  return { rate: pct(p), lo: pct(Math.max(0, centre - margin)), hi: pct(Math.min(1, centre + margin)), n };
}

/** Shipped and stayed shipped: merged/deployed, not reverted, no follow-up fix. */
export function isGoodOutcome(a) {
  return SHIPPED.has(a.outcome) && !a.reverted && !(a.followUpPrs?.length > 0);
}

const firstPass = (a) => SHIPPED.has(a.outcome) && (a.gateARetries || 0) === 0 && (a.gateBCycles || 1) <= 1;
const avg = (values) => (values.length ? Math.round((values.reduce((s, v) => s + v, 0) / values.length) * 10) / 10 : null);

function group(attempts, keyOf, minRuns) {
  const map = new Map();
  for (const a of attempts) {
    const key = keyOf(a);
    if (!key) continue;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(a);
  }
  return [...map.entries()]
    .map(([key, list]) => {
      const decided = list.filter((a) => DECIDED.has(a.outcome) && !isFactoryBlock(a));
      const quality = wilson(decided.filter(isGoodOutcome).length, decided.length);
      return {
        key,
        runs: list.length,
        decided: decided.length,
        shipped: list.filter((a) => SHIPPED.has(a.outcome)).length,
        blocked: list.filter((a) => a.outcome === "blocked").length,
        factoryBlocked: list.filter(isFactoryBlock).length,
        goodRate: quality,
        firstPass: wilson(decided.filter(firstPass).length, decided.length),
        enoughData: decided.length >= minRuns,
        avgDurationSec: avg(list.filter((a) => a.durationMs).map((a) => a.durationMs / 1000)),
        avgCostUsd: avg(list.filter((a) => a.usage?.runsWithUsage).map((a) => a.usage.costUsd)),
      };
    })
    .sort((x, y) => Number(y.enoughData) - Number(x.enoughData) || (y.goodRate.lo ?? -1) - (x.goodRate.lo ?? -1));
}

/** Ship rate with and without a task brief, and the average precision and recall of the briefs that were graded. */
export function taskBriefInsight(attempts, decided = attempts) {
  const withBrief = decided.filter((a) => a.taskBrief);
  const withoutBrief = decided.filter((a) => !a.taskBrief);
  const scored = attempts.filter((a) => a.briefScore && Number.isFinite(a.briefScore.precision));
  const mean = (xs) => (xs.length ? Math.round((xs.reduce((s, x) => s + x, 0) / xs.length) * 100) / 100 : null);
  // The control group (issues deliberately given no brief) is the fair comparison: "without" also contains attempts
  // from before briefs existed and issues too simple to need one.
  const control = decided.filter((a) => a.briefHoldout && !a.taskBrief);
  const reviewed = attempts.filter((a) => a.briefReview && a.briefReview.criteria > 0);
  return {
    withBrief: wilson(withBrief.filter(isGoodOutcome).length, withBrief.length),
    withoutBrief: wilson(withoutBrief.filter(isGoodOutcome).length, withoutBrief.length),
    controlGroup: wilson(control.filter(isGoodOutcome).length, control.length),
    // At the first independent review: the share of criteria that passed, and how often the reviewer found a serious
    // defect although every criterion passed (the brief's criteria missed something).
    reviewed: reviewed.length,
    avgCriteriaPassed: mean(reviewed.map((a) => a.briefReview.passed / a.briefReview.criteria)),
    criteriaMissed: wilson(reviewed.filter((a) => a.briefReview.criteriaMissed).length, reviewed.length),
    scored: scored.length,
    avgPrecision: mean(scored.map((a) => a.briefScore.precision)),
    avgRecall: mean(scored.map((a) => a.briefScore.recall)),
  };
}

/** Everything the Evals view needs. Old field names are kept for the existing UI. */
export function summarizeAttempts(attempts, { minRuns = 5 } = {}) {
  const decided = attempts.filter((a) => DECIDED.has(a.outcome) && !isFactoryBlock(a));
  const merged = attempts.filter((a) => SHIPPED.has(a.outcome));
  const prDecided = attempts.filter((a) => SHIPPED.has(a.outcome) || a.outcome === "closed_unmerged");
  const mergedOld = merged.filter((a) => a.mergedAt && Date.now() - Date.parse(a.mergedAt) >= 14 * 86_400_000);
  const withCi = attempts.filter((a) => a.ciFirstResult);
  const passedGateB = attempts.filter((a) => a.verdicts?.some((v) => v.passed) && (SHIPPED.has(a.outcome) || a.outcome === "closed_unmerged"));
  const verifierMiss = (a) => (a.reviewFindingRounds || 0) > 0 || (a.ciFailuresAfterGateB || 0) > 0 || a.reverted;
  const byImplementer = group(attempts, (a) => (a.roles?.implementer ? `${a.roles.implementer.driver}/${a.roles.implementer.model || "default"}` : null), minRuns);
  const retryWins = {};
  for (const a of merged) retryWins[a.gateARetries || 0] = (retryWins[a.gateARetries || 0] || 0) + 1;
  const withLessons = decided.filter((a) => (a.lessonsInjected || 0) > 0);
  const withoutLessons = decided.filter((a) => !(a.lessonsInjected > 0));
  const good = decided.filter(isGoodOutcome).length;
  return {
    // Existing fields (now per attempt, not per event)
    totalRuns: attempts.length,
    shipped: merged.length,
    blocked: attempts.filter((a) => a.outcome === "blocked").length,
    // Why runs blocked, so factory failures and code failures can be told apart.
    blockedByKind: attempts.filter((a) => a.outcome === "blocked").reduce((m, a) => ((m[blockOf(a).blockKind || "unrecorded"] = (m[blockOf(a).blockKind || "unrecorded"] || 0) + 1), m), {}),
    blockedByClass: attempts.filter((a) => a.outcome === "blocked").reduce((m, a) => ((m[blockOf(a).blockClass || "unrecorded"] = (m[blockOf(a).blockClass || "unrecorded"] || 0) + 1), m), {}),
    shipRatePct: wilson(good, decided.length).rate ?? 0,
    firstPassRatePct: wilson(decided.filter(firstPass).length, decided.length).rate ?? 0,
    avgDurationSec: avg(attempts.filter((a) => a.durationMs).map((a) => a.durationMs / 1000)) ?? 0,
    totalGateBDefectsCaught: attempts.reduce((s, a) => s + (a.gateBDefects || 0), 0),
    byModel: byImplementer.map((g) => {
      const [driver, model] = g.key.split("/");
      return {
        key: g.key, driver, model, runs: g.decided, shipped: g.shipped, blocked: g.blocked, factoryBlocked: g.factoryBlocked,
        shipRatePct: g.goodRate.rate ?? 0, shipCi: g.goodRate, firstPassRatePct: g.firstPass.rate ?? 0,
        enoughData: g.enoughData, avgDurationSec: g.avgDurationSec ?? 0, avgCostUsd: g.avgCostUsd,
        defectsCaught: attempts.filter((a) => a.roles?.implementer && `${a.roles.implementer.driver}/${a.roles.implementer.model || "default"}` === g.key).reduce((s, a) => s + (a.gateBDefects || 0), 0),
      };
    }),
    recent: attempts.slice(0, 20),
    // New: quality after merge, verifier calibration, cost, segments, insights
    minRuns,
    shipCi: wilson(good, decided.length),
    quality: {
      mergeRate: wilson(merged.length, prDecided.length),
      revertRate: wilson(merged.filter((a) => a.reverted).length, merged.length),
      followUpRate: wilson(mergedOld.filter((a) => a.followUpPrs?.length > 0).length, mergedOld.length),
      ciFirstPassRate: wilson(withCi.filter((a) => a.ciFirstResult === "SUCCESS").length, withCi.length),
      avgReviewRounds: avg(merged.map((a) => a.reviewFindingRounds || 0)),
      avgTimeToMergeMin: avg(merged.filter((a) => a.timeToMergeMs).map((a) => a.timeToMergeMs / 60_000)),
    },
    verifier: {
      gateBPassed: passedGateB.length,
      missRate: wilson(passedGateB.filter(verifierMiss).length, passedGateB.length),
      avgRejectionsPerAttempt: avg(attempts.map((a) => (a.verdicts || []).filter((v) => !v.passed).length)),
      byDriver: group(attempts.filter((a) => a.roles?.verifier?.length), (a) => a.roles.verifier.at(-1).driver, minRuns).map((g) => ({ driver: g.key, runs: g.runs })),
    },
    cost: {
      runsWithUsage: attempts.reduce((s, a) => s + (a.usage?.runsWithUsage || 0), 0),
      totalCostUsd: Math.round(attempts.reduce((s, a) => s + (a.usage?.costUsd || 0), 0) * 100) / 100,
      avgTurnsPerAttempt: avg(attempts.filter((a) => a.usage?.runsWithUsage).map((a) => a.usage.turns)),
      avgCacheReadTokens: avg(attempts.filter((a) => a.usage?.runsWithUsage).map((a) => a.usage.cacheReadTokens)),
      rateLimitPauses: attempts.reduce((s, a) => s + (a.rateLimitPauses || 0), 0),
    },
    byTier: group(attempts, (a) => a.tier, minRuns),
    byPackage: group(attempts.flatMap((a) => (a.packages || []).map((p) => ({ ...a, _pkg: p }))), (a) => a._pkg, minRuns).slice(0, 8),
    insights: {
      shippedByGateARetries: retryWins,
      lessons: { withLessons: wilson(withLessons.filter(isGoodOutcome).length, withLessons.length), withoutLessons: wilson(withoutLessons.filter(isGoodOutcome).length, withoutLessons.length) },
      // Do task briefs pay for themselves? Ship rate with and without one, and how well briefs named the files that
      // were actually changed (graded by plain code at Gate A).
      taskBrief: taskBriefInsight(attempts, decided),
    },
  };
}

/**
 * Order implementer candidates by evidence: decided attempts' good-outcome Wilson lower bound
 * (same tier when there is enough data). Candidates without minRuns keep their configured order
 * after the evidenced ones; with no evidence at all the configured order is unchanged.
 */
export function rankDriversByEvidence(attempts, { candidates, tier = null, minRuns = 5 }) {
  const ranked = rankByScore(attempts, { candidates, tier, minRuns });
  // Quality floor: a CLI that rarely ships (under FACTORY_MIN_SHIP_RATE, 20%, over FACTORY_MIN_SHIP_RUNS, 15, decided
  // runs that were not factory failures) is not the first choice for anything but simple (fast-tier) issues, even when
  // no other CLI has enough history to compare with. It stays in the chain as a fallback.
  if (tier === "fast") return ranked;
  const floorRate = Number(process.env.FACTORY_MIN_SHIP_RATE ?? 0.2);
  const floorRuns = Number(process.env.FACTORY_MIN_SHIP_RUNS) || 15;
  const weak = new Set(
    ranked.filter((driver) => {
      const list = attempts.filter((a) => a.roles?.implementer?.driver === driver && DECIDED.has(a.outcome) && !isFactoryBlock(a));
      return list.length >= floorRuns && list.filter(isGoodOutcome).length / list.length < floorRate;
    })
  );
  if (weak.size === 0 || weak.size === ranked.length) return ranked;
  return [...ranked.filter((d) => !weak.has(d)), ...ranked.filter((d) => weak.has(d))];
}

function rankByScore(attempts, { candidates, tier = null, minRuns = 5 }) {
  const score = (driver) => {
    const pick = (list) => list.filter((a) => a.roles?.implementer?.driver === driver && DECIDED.has(a.outcome) && !isFactoryBlock(a));
    let list = tier ? pick(attempts.filter((a) => a.tier === tier)) : [];
    if (list.length < minRuns) list = pick(attempts);
    return list.length >= minRuns ? wilson(list.filter(isGoodOutcome).length, list.length).lo : null;
  };
  const scored = candidates.map((driver, idx) => ({ driver, idx, lo: score(driver) }));
  if (!scored.some((s) => s.lo !== null)) return [...candidates];
  // A CLI with no record keeps the place it was given. Ranking it below every CLI that has a record meant a CLI
  // the scheduler had assigned to a slot (Devin, back from a quota limit) was always swapped for the one with a
  // history, and so could never get a history of its own. Only CLIs that have a record trade places with each other.
  const ranked = scored.filter((s) => s.lo !== null).sort((a, b) => b.lo - a.lo || a.idx - b.idx);
  let next = 0;
  return scored.map((s) => (s.lo === null ? s.driver : ranked[next++].driver));
}

// ---------------------------------------------------------------------------------------------
// Transcripts of agent runs (gzipped JSONL, secrets redacted, pruned by age and count).

const SECRET_PATTERNS =
  /ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{32,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----|(?<=Bearer\s)[A-Za-z0-9._~+/-]{20,}/g;

export function redactSecrets(text) {
  return String(text).replace(SECRET_PATTERNS, "[REDACTED]");
}

export function transcriptsDir(state) {
  return path.join(path.dirname(path.resolve(state.dbPath)), "transcripts");
}

export function saveTranscript(dir, { repo, issueNumber, role, driver, ok, lines }) {
  if (!lines?.length) return null;
  fs.mkdirSync(dir, { recursive: true });
  const safeRepo = String(repo).replace(/[^A-Za-z0-9._-]+/g, "_");
  const name = `${safeRepo}__${issueNumber}__${Date.now()}__${role}__${driver}__${ok ? "ok" : "fail"}.jsonl.gz`;
  fs.writeFileSync(path.join(dir, name), zlib.gzipSync(redactSecrets(lines.join("\n"))));
  pruneTranscripts(dir);
  return name;
}

/** Keep failed runs 30 days and successful ones 7 days, at most 400 files. */
export function pruneTranscripts(dir, { now = Date.now(), maxFiles = 400 } = {}) {
  let files;
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl.gz"));
  } catch {
    return;
  }
  const meta = files.map((f) => ({ f, ts: Number(f.split("__")[2]) || 0, failed: f.includes("__fail.") })).sort((a, b) => b.ts - a.ts);
  meta.forEach((m, idx) => {
    const maxAge = (m.failed ? 30 : 7) * 86_400_000;
    if (idx >= maxFiles || now - m.ts > maxAge) fs.rmSync(path.join(dir, m.f), { force: true });
  });
}

/** @param {string} dir @param {{ repo?: string | null, issueNumber?: number | null }} [options] */
export function listTranscripts(dir, { repo = null, issueNumber = null } = {}) {
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl.gz"));
  } catch {
    return [];
  }
  return files
    .map((name) => {
      const [r, issue, ts, role, driver, status] = name.replace(/\.jsonl\.gz$/, "").split("__");
      return { name, repo: r, issueNumber: Number(issue), at: new Date(Number(ts)).toISOString(), role, driver, ok: status === "ok" };
    })
    .filter((t) => (!repo || t.repo === String(repo).replace(/[^A-Za-z0-9._-]+/g, "_")) && (!issueNumber || t.issueNumber === Number(issueNumber)))
    .sort((a, b) => b.at.localeCompare(a.at));
}

/** Read a transcript by name (validated against path traversal). */
export function readTranscript(dir, name) {
  if (!/^[A-Za-z0-9._-]+__\d+__\d+__[a-z_-]+__[A-Za-z0-9._-]+__(ok|fail)\.jsonl\.gz$/.test(String(name))) return null;
  const file = path.join(dir, name);
  if (path.dirname(path.resolve(file)) !== path.resolve(dir) || !fs.existsSync(file)) return null;
  return zlib.gunzipSync(fs.readFileSync(file)).toString("utf8");
}

/**
 * Post-merge quality from later merged PRs: a GitHub revert ("Reverts owner/repo#N") marks the
 * attempt reverted; a fix/bug/regression PR merged within 14 days that touches the same files is
 * a follow-up fix. Returns the updates applied.
 */
export function applyPostMergeSignals(state, repo, mergedPrs, { now = Date.now() } = {}) {
  const updates = [];
  for (const a of listAttempts(state, { repo, limit: 500 })) {
    if (!a.prNumber || !a.mergedAt || !SHIPPED.has(a.outcome)) continue;
    const mergedMs = Date.parse(a.mergedAt);
    if (!Number.isFinite(mergedMs) || now - mergedMs > 90 * 86_400_000) continue;
    const patch = {};
    const revert = mergedPrs.find(
      (pr) =>
        pr.number !== a.prNumber &&
        (new RegExp(`Reverts\\s+[\\w.-]+/[\\w.-]+#${a.prNumber}\\b`).test(pr.body || "") ||
          (/^Revert\b/i.test(pr.title || "") && new RegExp(`#${a.prNumber}\\b`).test(`${pr.title} ${pr.body || ""}`)))
    );
    if (revert && !a.reverted) Object.assign(patch, { reverted: true, revertedBy: revert.number, revertedAt: revert.mergedAt || null });
    const files = new Set(a.changedFiles || []);
    const followUps = mergedPrs
      .filter((pr) => {
        const at = Date.parse(pr.mergedAt || "");
        return (
          pr.number !== a.prNumber &&
          pr.number !== revert?.number &&
          at > mergedMs &&
          at - mergedMs <= 14 * 86_400_000 &&
          /\b(fix|fixes|bug|regression|hotfix|follow[- ]?up)\b/i.test(pr.title || "") &&
          (pr.files || []).some((f) => files.has(typeof f === "string" ? f : f.path))
        );
      })
      .map((pr) => pr.number);
    const known = new Set(a.followUpPrs || []);
    if (followUps.some((n) => !known.has(n))) patch.followUpPrs = [...new Set([...known, ...followUps])];
    if (Object.keys(patch).length > 0) {
      updateAttemptById(state, a.id, patch);
      updates.push({ issueNumber: a.issueNumber, ...patch });
    }
  }
  return updates;
}

// ---------------------------------------------------------------------------------------------
// Plan quality: published Research & Plan plans joined with their subtasks' eval attempts.

export function recordPublishedPlan(state, { planId, repo, epicNumber, epicTitle, subtasks }) {
  db(state)
    .prepare("INSERT INTO plans (id, repo, created_at, data) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data")
    .run(`${repo}#${planId}`, repo, new Date().toISOString(), JSON.stringify({ planId, epicNumber, epicTitle, subtasks }));
}

const CLARIFY = /clarif|owner|approval|question|ambigu|unclear|decision/i;

/** Per plan: how its subtasks fared (shipped first pass, blocked, needed clarification, reverted). */
export function planQuality(state, repo, { limit = 20 } = {}) {
  const plans = db(state).prepare("SELECT data FROM plans WHERE repo = ? ORDER BY created_at DESC LIMIT ?").all(repo, limit).map((r) => JSON.parse(String(r.data)));
  const latestByIssue = new Map();
  for (const a of listAttempts(state, { repo, limit: 2000 })) if (!latestByIssue.has(a.issueNumber)) latestByIssue.set(a.issueNumber, a);
  return plans.map((plan) => {
    const attempts = plan.subtasks.map((st) => latestByIssue.get(st.number)).filter(Boolean);
    return {
      planId: plan.planId,
      epicNumber: plan.epicNumber,
      epicTitle: plan.epicTitle,
      subtasks: plan.subtasks.length,
      started: attempts.length,
      shipped: attempts.filter((a) => SHIPPED.has(a.outcome)).length,
      firstPass: attempts.filter(firstPass).length,
      blocked: attempts.filter((a) => a.outcome === "blocked").length,
      neededClarification: attempts.filter((a) => a.outcome === "blocked" && CLARIFY.test(a.blockedReason || "")).length,
      reverted: attempts.filter((a) => a.reverted).length,
    };
  });
}

/** Why subtasks from earlier plans got blocked: fed back into the planner prompt. */
export function plannerGuidance(state, repo, { limit = 8 } = {}) {
  const planned = new Set(
    db(state).prepare("SELECT data FROM plans WHERE repo = ?").all(repo).flatMap((r) => JSON.parse(String(r.data)).subtasks.map((st) => st.number))
  );
  return listAttempts(state, { repo, limit: 2000 })
    .filter((a) => planned.has(a.issueNumber) && a.outcome === "blocked" && a.blockedReason)
    .slice(0, limit)
    .map((a) => `#${a.issueNumber} ${a.title ? `(${a.title.slice(0, 80)}) ` : ""}was blocked: ${a.blockedReason.replace(/\s+/g, " ").slice(0, 200)}`);
}

/**
 * The implementer CLI with the best record on these packages (merged rate 60%, first-pass rate 40%), among
 * `candidates`, when at least two candidates have `minRuns` attempts there and the best beats `current` by 15 points.
 * Returns null when there is not enough evidence.
 */
export function bestImplementerForPackages(state, repo, packages = [], candidates = [], current = "", { minRuns = 4, limit = 400 } = {}) {
  if (!packages.length || candidates.length < 2 || !state?.db) return null;
  const rows = db(state).prepare("SELECT outcome, data FROM eval_attempts WHERE repo = ? ORDER BY started_at DESC LIMIT ?").all(repo, limit);
  const stats = new Map();
  for (const row of rows) {
    const a = JSON.parse(String(row.data || "{}"));
    const impl = a.roles?.implementer;
    const driver = String((typeof impl === "string" ? impl : impl?.driver) || "").toLowerCase();
    if (!driver || !candidates.includes(driver) || !(a.packages || []).some((p) => packages.includes(p))) continue;
    if (row.outcome === "in_progress") continue;
    const s = stats.get(driver) || { runs: 0, merged: 0, firstPass: 0 };
    s.runs++;
    if (row.outcome === "merged" || row.outcome === "deployed") s.merged++;
    if ((a.gateARetries || 0) === 0 && (a.gateBCycles || 0) <= 1) s.firstPass++;
    stats.set(driver, s);
  }
  const scored = [...stats].filter(([, s]) => s.runs >= minRuns).map(([d, s]) => [d, (100 * s.merged / s.runs) * 0.6 + (100 * s.firstPass / s.runs) * 0.4]);
  if (scored.length < 2) return null;
  scored.sort((x, y) => y[1] - x[1]);
  const [best, bestScore] = scored[0];
  const currentScore = scored.find(([d]) => d === current)?.[1];
  if (best === current || (currentScore !== undefined && bestScore - currentScore < 15)) return null;
  return best;
}
