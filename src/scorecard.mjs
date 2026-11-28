// Per-stage scorecard (after Uber measuring each managed agent per unit of value: cost per merged PR, quality signals
// such as revert rate and reviewer F1, and volume). Here: attempts and minutes per shipped issue, Gate A retries,
// Gate B rejections and misses, finding precision by category, CI first pass, change failure and revert rates.

const SHIPPED = new Set(["merged", "deployed"]);
const pct = (n, d) => (d ? Math.round((1000 * n) / d) / 10 : null);
const avg = (xs) => (xs.length ? Math.round((10 * xs.reduce((s, x) => s + x, 0)) / xs.length) / 10 : null);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) / 2)];
};
const minutesBetween = (t, from, to) => {
  const a = Date.parse(t?.[from] || "");
  const b = Date.parse(t?.[to] || "");
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? Math.round((b - a) / 60_000) : null;
};

/** @param {{ attempts?: any[], items?: any[], findingStats?: Record<string, { kept: number, dropped: number }> }} input */
export function computeScorecard({ attempts = [], items = [], findingStats = {} }) {
  const shippedIssues = new Set(attempts.filter((a) => SHIPPED.has(a.outcome)).map((a) => `${a.repo}#${a.issueNumber}`));
  const attemptsForShipped = attempts.filter((a) => shippedIssues.has(`${a.repo}#${a.issueNumber}`)).length;
  const shipped = attempts.filter((a) => SHIPPED.has(a.outcome));
  const firstPass = shipped.filter((a) => (a.gateARetries || 0) === 0 && (a.gateBCycles || 1) <= 1).length;
  const verdicts = attempts.flatMap((a) => a.verdicts || []);
  const merged = attempts.filter((a) => SHIPPED.has(a.outcome));
  const misses = merged.filter((a) => (a.reviewFindingRounds || 0) > 0 || (a.ciFailuresAfterGateB || 0) > 0 || a.reverted).length;
  const withCi = attempts.filter((a) => a.ciFirstResult);
  const deployedItems = items.filter((it) => ["deployed", "monitoring_deploy"].includes(it.stage)).length;
  const failedDeploys = items.filter((it) => it.stage === "deploy_failed").length;
  const blocks = attempts.filter((a) => a.outcome === "blocked");
  const byClass = blocks.reduce((m, a) => ((m[a.blockClass || "unrecorded"] = (m[a.blockClass || "unrecorded"] || 0) + 1), m), {});
  const precision = Object.fromEntries(
    Object.entries(findingStats).map(([cat, s]) => [cat, { kept: s.kept, dropped: s.dropped, keptPct: pct(s.kept, s.kept + s.dropped) }])
  );
  return {
    implement: {
      attempts: attempts.length,
      shippedIssues: shippedIssues.size,
      attemptsPerShippedIssue: shippedIssues.size ? Math.round((10 * attemptsForShipped) / shippedIssues.size) / 10 : null,
      firstPassPct: pct(firstPass, shipped.length),
      medianMinutes: median(items.map((it) => minutesBetween(it.timeline, "claimedAt", "implementedAt")).filter((m) => m !== null)),
    },
    gateA: {
      avgRetries: avg(attempts.map((a) => a.gateARetries || 0)),
      retriedPct: pct(attempts.filter((a) => (a.gateARetries || 0) > 0).length, attempts.length),
    },
    gateB: {
      reviews: verdicts.length,
      rejectedPct: pct(verdicts.filter((v) => !v.passed).length, verdicts.length),
      missPct: pct(misses, merged.length),
      findingsByCategory: precision,
    },
    fixer: {
      runsPerShippedIssue: shippedIssues.size ? Math.round((10 * attempts.filter((a) => shippedIssues.has(`${a.repo}#${a.issueNumber}`)).reduce((n, a) => n + (a.roles?.fixers?.length || 0), 0)) / shippedIssues.size) / 10 : null,
    },
    prPilot: {
      ciFirstPassPct: pct(withCi.filter((a) => a.ciFirstResult === "success").length, withCi.length),
      avgReviewRounds: avg(merged.map((a) => a.reviewFindingRounds || 0)),
    },
    deploy: {
      changeFailurePct: pct(failedDeploys, deployedItems + failedDeploys),
      revertPct: pct(merged.filter((a) => a.reverted).length, merged.length),
    },
    blocks: { total: blocks.length, byClass },
  };
}
