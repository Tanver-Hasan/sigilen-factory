// The research agent's queue. When the factory stops on an issue, the issue is handed to a read-only research agent
// before it is handed to the owner: the agent diagnoses the stop and either sends the work back with a plan, re-runs
// CI, makes it wait for other work, or asks the owner one precise question. This module turns the factory's records
// into the queue an owner can read: what is waiting for research, what is being researched now, what research decided
// and what became of it, and what is left for the owner.

import { blockKey, RESEARCH_STAGES, unblockResearchMax } from "./unblock-research.mjs";

const clip = (v, n) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/** What the research agent decided, in words. */
export const VERDICT_TEXT = {
  retry_with_plan: "Sent back to the queue with a plan",
  rerun_ci: "CI re-run",
  wait_for: "Waiting for other work",
  needs_owner: "Needs your decision",
  factory_problem: "A problem in the factory itself",
};

/**
 * Is this issue with the research agent right now (waiting for it, or being researched)?
 * @param {any} item
 * @param {{ running?: Set<number>, max?: number }} [ctx]
 * @returns {"running" | "waiting" | null}
 */
export function researchState(item, { running = new Set(), max = unblockResearchMax() } = {}) {
  if (!item || !RESEARCH_STAGES.includes(item.stage) || item.deferred || item.redesigning) return null;
  if (running.has(item.issueNumber)) return "running";
  if (!String(item.reason || "").trim()) return null;
  if (item.unblock?.key === blockKey(item.reason)) return null; // this stop has been researched already
  if ((item.unblock?.moves || 0) >= max) return null; // research has moved it as often as it may
  return "waiting";
}

/** What became of an issue after research acted on it, from the stage it is in now. */
export function outcomeAfterResearch(item) {
  const stage = String(item?.stage || "");
  const action = item?.unblock?.action;
  if (["deployed", "completed", "deploy_skipped"].includes(stage)) return { kind: "done", text: "Finished" };
  if (["merged", "monitoring_deploy"].includes(stage)) return { kind: "done", text: "Merged; deploying" };
  if (["pr_open", "ready_for_review"].includes(stage)) return { kind: "moving", text: `Pull request #${item.prNumber || "?"} open` };
  if (["implementing", "gate_a", "gate_a_passed", "gate_b", "gate_b_rework", "creating_pr"].includes(stage)) return { kind: "moving", text: "Being built again" };
  if (["approved", "queued"].includes(stage)) return { kind: "moving", text: "Back in the queue" };
  if (stage === "waiting_dependency") return { kind: "moving", text: `Waiting for ${(item.waitingOn || []).map((n) => `#${n}`).join(", ") || "other work"}` };
  if (stage === "paused_rate_limit") return { kind: "moving", text: "Paused for agent quota" };
  if (stage === "needs_owner_approval" || action === "needs_owner") return { kind: "you", text: "Waiting for your decision" };
  if (stage === "blocked") {
    if (action === "factory_problem") return { kind: "you", text: "Blocked: retried once after the next factory update" };
    return { kind: "you", text: "Blocked again" };
  }
  return { kind: "moving", text: stage.replace(/_/g, " ") || "unknown" };
}

/**
 * @param {{ items?: any[], repoFull: string, running?: Set<number>, max?: number, budget?: any, now?: number, recentHours?: number }} input
 */
export function buildResearchQueue({ items = [], repoFull, running = new Set(), max = unblockResearchMax(), budget = null, now = Date.now(), recentHours = 72 }) {
  const mine = items.filter((it) => it.repo === repoFull && it.issueNumber);
  const entry = (it) => ({
    issue: it.issueNumber,
    title: clip(it.title, 140),
    stage: it.stage,
    pr: it.prNumber ?? null,
    stoppedBecause: clip(it.reason, 600),
    since: it.updatedAt || null,
    holdsUp: Array.isArray(it.holdsUp) ? it.holdsUp : [],
    moves: it.unblock?.moves || 0,
    maxMoves: max,
  });
  const decided = (it) => ({
    ...entry(it),
    verdict: it.unblock.action,
    verdictText: VERDICT_TEXT[it.unblock.action] || String(it.unblock.action || "").replace(/_/g, " "),
    researchedAt: it.unblock.at || null,
    by: it.unblock.driver || null,
    rootCause: clip(it.unblock.rootCause, 900),
    plan: clip(String(it.retryPlan || "").replace(/^[\s\S]*?Follow this plan:\s*/, ""), 1400),
    question: clip(it.unblock.question, 500),
    recommendation: clip(it.unblock.recommendation, 600),
    outcome: outcomeAfterResearch(it),
  });

  const inResearch = [];
  const waiting = [];
  for (const it of mine) {
    const s = researchState(it, { running, max });
    if (s === "running") inResearch.push(entry(it));
    else if (s === "waiting") waiting.push(entry(it));
  }
  // Most blocking first, then the one that has waited longest.
  waiting.sort((a, b) => b.holdsUp.length - a.holdsUp.length || String(a.since || "").localeCompare(String(b.since || "")));

  const cutoff = now - recentHours * 3_600_000;
  const researched = mine.filter((it) => it.unblock?.action && Date.parse(it.unblock.at || "") >= cutoff).map(decided);
  // Left for the owner: research asked a question, found a factory fault, or the issue stopped again after research.
  const forYou = researched.filter((e) => e.outcome.kind === "you").sort((a, b) => String(b.researchedAt || "").localeCompare(String(a.researchedAt || "")));
  const handled = researched.filter((e) => e.outcome.kind !== "you").sort((a, b) => String(b.researchedAt || "").localeCompare(String(a.researchedAt || "")));
  // Stopped issues research will not take: it has moved them as often as it may, or the stop has no recorded reason.
  const leftAlone = mine
    .filter((it) => RESEARCH_STAGES.includes(it.stage) && !it.deferred && !researchState(it, { running, max }) && !(it.unblock?.action && Date.parse(it.unblock.at || "") >= cutoff))
    .map((it) => ({ ...entry(it), why: (it.unblock?.moves || 0) >= max ? `research has already moved it ${max} times` : it.unblock?.action ? "researched earlier; nothing has changed since" : "no reason was recorded for the stop" }));

  const verdicts = {};
  for (const e of researched) verdicts[e.verdict] = (verdicts[e.verdict] || 0) + 1;
  const moved = researched.filter((e) => ["retry_with_plan", "rerun_ci", "wait_for"].includes(e.verdict));
  const worked = moved.filter((e) => e.outcome.kind === "done" || /Pull request/.test(e.outcome.text)).length;
  return {
    counts: { waiting: waiting.length, researching: inResearch.length, forYou: forYou.length, handled: handled.length, leftAlone: leftAlone.length },
    budget: budget ? { used: budget.total || 0, limit: budget.limit ?? null, byKind: budget.byKind || {} } : null,
    record: { hours: recentHours, researched: researched.length, verdicts, movedOn: moved.length, reachedPullRequest: worked },
    researching: inResearch,
    waiting,
    forYou,
    handled,
    leftAlone,
  };
}
