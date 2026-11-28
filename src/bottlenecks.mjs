// Where the factory loses time, and which failures are the factory's own (plain code, from its own records).
//
//  - Time per stage: how long issues sat in each stage, from the stage changes in the event log. This includes the
//    stages nothing measures elsewhere: waiting for a slot (approved, queued), waiting for other issues, blocked.
//  - Started work standing idle: issues with work done that nothing is running right now.
//  - Systemic failures: the same failure on two or more issues is not those issues' fault. It is recorded as a
//    papercut, so it reaches Needs you and the research agent as one factory problem instead of N blocked issues.
//  - Capacity: how many CLIs are usable, which is what limits throughput when it is below the number of slots.
import { blockKey } from "./unblock-research.mjs";

const HOUR = 3_600_000;
const WAITING_STAGES = new Set(["approved", "queued", "paused_rate_limit", "waiting_dependency", "blocked", "needs_owner_approval"]);
const DONE_STAGES = new Set(["deployed", "completed", "closed", "deploy_skipped", "pr_closed"]);
const round = (x) => Math.round(x * 10) / 10;
const median = (xs) => {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};

/**
 * Hours each issue spent in each stage, from its stage-change events (oldest first), up to `now` for the stage it is in.
 * @param {Array<{ at: string, type: string, data?: any }>} events
 * @returns {Record<string, number>}
 */
export function stageHours(events = [], now = Date.now()) {
  const changes = events.filter((e) => e.type === "stage" && e.data?.to).map((e) => ({ at: Date.parse(e.at), to: String(e.data.to) })).filter((e) => Number.isFinite(e.at)).sort((a, b) => a.at - b.at);
  const hours = {};
  for (let i = 0; i < changes.length; i++) {
    const end = i + 1 < changes.length ? changes[i + 1].at : DONE_STAGES.has(changes[i].to) ? changes[i].at : now;
    hours[changes[i].to] = (hours[changes[i].to] || 0) + Math.max(0, end - changes[i].at) / HOUR;
  }
  return hours;
}

/** The same failure on several issues: `[{ key, issues, sample }]`, most widespread first. */
export function systemicFailures(items = [], { minIssues = 2 } = {}) {
  const groups = new Map();
  const add = (issue, text) => {
    const reason = String(text || "").trim();
    if (reason.length < 20) return;
    // The part after the generic prefix is what identifies the failure ("Gate A failed (x) after 3 fix retries: ...").
    const core = reason.replace(/^[^:]{0,80}:\s*/, "").replace(/```/g, "").trim() || reason;
    const key = blockKey(core.slice(0, 220));
    const g = groups.get(key) || { key, issues: new Set(), sample: core.replace(/\s+/g, " ").slice(0, 240) };
    g.issues.add(issue);
    groups.set(key, g);
  };
  for (const it of items) {
    if (it.stage === "blocked" || it.stage === "waiting_dependency") add(it.issueNumber, it.reason);
    for (const f of it.failures || []) add(it.issueNumber, f.text);
  }
  return [...groups.values()]
    .filter((g) => g.issues.size >= minIssues)
    .map((g) => ({ key: g.key, issues: [...g.issues].sort((a, b) => a - b), sample: g.sample }))
    .sort((a, b) => b.issues.length - a.issues.length);
}

/**
 * What the factory's own gates let through: CI failures after its reviewer passed the change, and review-fix rounds
 * by who raised the finding. Each one costs a full fix, Gate A, Gate B and push round.
 * @param {any[]} attempts
 */
export function lateSignals(attempts = []) {
  const withPr = attempts.filter((a) => a.prNumber || (a.reviewFindingRounds || 0) > 0 || (a.ciFailuresAfterGateB || 0) > 0 || ["pr_open", "merged", "deployed"].includes(a.outcome));
  const sum = (key) => attempts.reduce((n, a) => n + (Number(a[key]) || 0), 0);
  const reviewRoundsBy = {};
  for (const a of attempts) for (const [kind, n] of Object.entries(a.reviewRoundsBy || {})) reviewRoundsBy[kind] = (reviewRoundsBy[kind] || 0) + (Number(n) || 0);
  return {
    attempts: attempts.length,
    reachedPr: withPr.length,
    ciFailuresAfterReview: sum("ciFailuresAfterGateB"),
    attemptsWithCiFailureAfterReview: attempts.filter((a) => (a.ciFailuresAfterGateB || 0) > 0).length,
    reviewRounds: sum("reviewFindingRounds"),
    attemptsWithReviewRounds: attempts.filter((a) => (a.reviewFindingRounds || 0) > 0).length,
    reviewRoundsBy,
  };
}

/**
 * The bottleneck report.
 * @param {{ items?: any[], eventsFor?: (item: any) => any[], running?: Set<number>, drivers?: Record<string, any>, slots?: number, now?: number, days?: number, attempts?: any[] }} params
 */
export function bottleneckReport({ items = [], eventsFor = () => [], running = new Set(), drivers = {}, slots = 0, now = Date.now(), days = 7, attempts = [] }) {
  const since = now - days * 24 * HOUR;
  const recent = items.filter((it) => (Date.parse(it.updatedAt || it.createdAt || "") || 0) >= since);
  const perStage = {};
  for (const it of recent) {
    for (const [stage, h] of Object.entries(stageHours(eventsFor(it), now))) {
      const s = (perStage[stage] ||= { stage, issues: 0, totalHours: 0, each: [] });
      s.issues += 1;
      s.totalHours += h;
      s.each.push(h);
    }
  }
  const stages = Object.values(perStage)
    .map((s) => ({ stage: s.stage, kind: WAITING_STAGES.has(s.stage) ? "waiting" : DONE_STAGES.has(s.stage) ? "done" : "working", issues: s.issues, totalHours: round(s.totalHours), medianHours: round(median(s.each) ?? 0) }))
    .filter((s) => s.kind !== "done")
    .sort((a, b) => b.totalHours - a.totalHours);
  const waitingHours = stages.filter((s) => s.kind === "waiting").reduce((sum, s) => sum + s.totalHours, 0);
  const workingHours = stages.filter((s) => s.kind === "working").reduce((sum, s) => sum + s.totalHours, 0);

  const idleStarted = items
    .filter((it) => ["approved", "implementing", "gate_a_passed", "gate_b_rework", "paused_rate_limit"].includes(it.stage) && !running.has(it.issueNumber) && ((it.linesChanged || 0) > 0 || it.implCompleted))
    .map((it) => ({ issue: it.issueNumber, stage: it.stage, linesChanged: it.linesChanged || 0, idleHours: round((now - (Date.parse(it.updatedAt || "") || now)) / HOUR), ageHours: round((now - (Date.parse(it.createdAt || "") || now)) / HOUR) }))
    .sort((a, b) => b.ageHours - a.ageHours);

  const driverList = Object.entries(drivers).map(([name, h]) => ({ name, status: h?.status || "unknown", until: h?.cooldownUntil || null }));
  const usable = driverList.filter((d) => d.status === "healthy" || d.status === "ready").length;

  const findings = [];
  if (waitingHours > workingHours && waitingHours > 0) findings.push(`Issues spent ${round(waitingHours)} h waiting and ${round(workingHours)} h being worked on in the last ${days} days: the queue, not the work, is where time goes.`);
  if (stages[0]) findings.push(`The stage with the most time in it is "${stages[0].stage}" (${stages[0].totalHours} h across ${stages[0].issues} issues, median ${stages[0].medianHours} h).`);
  if (idleStarted.length > Math.max(1, slots)) findings.push(`${idleStarted.length} started issues are standing idle for ${slots} slots: finish them before starting more.`);
  if (driverList.length && usable < Math.min(2, driverList.length)) findings.push(`Only ${usable} of ${driverList.length} CLIs is usable: independent review on a second CLI is not possible and every slot shares one quota.`);
  const late = lateSignals(attempts);
  if (late.reachedPr > 0 && late.attemptsWithCiFailureAfterReview * 2 >= late.reachedPr) findings.push(`${late.attemptsWithCiFailureAfterReview} of ${late.reachedPr} pull requests failed CI after the factory's reviewer passed them: Gate A does not run everything CI runs.`);
  const topReviewer = Object.entries(late.reviewRoundsBy).sort((a, b) => b[1] - a[1])[0];
  if (topReviewer && topReviewer[1] >= 3) findings.push(`${topReviewer[1]} review-fix rounds came from ${topReviewer[0]}: turn its repeated findings into rules so they are caught before the pull request.`);
  const systemic = systemicFailures(items);
  for (const s of systemic.slice(0, 3)) findings.push(`The same failure hit issues ${s.issues.map((n) => `#${n}`).join(", ")}: ${s.sample.slice(0, 140)}`);

  return { at: new Date(now).toISOString(), days, waitingHours: round(waitingHours), workingHours: round(workingHours), stages, idleStarted, systemic, late, capacity: { slots, usableClis: usable, clis: driverList }, findings };
}
