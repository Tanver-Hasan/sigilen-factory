import { isPaused } from "./pause.mjs";
import { writeJsonAtomic } from "./atomic-file.mjs";
import path from "node:path";
import fs from "node:fs";
import { sendFactoryAlert } from "./alerts.mjs";
import { applyCure, cureFor, ladderRung } from "./self-heal.mjs";
import { getRepoConfig, loadConfig } from "./config.mjs";
import { StateStore } from "./state.mjs";

// Step bodies of the durable workflows (workflows/*.ts). They run in the factory process with full Node access.

import { RetryableError, getStepMetadata } from "workflow";

// Transient failures (network, GitHub 5xx or rate limits) are retried by the engine with a growing delay; anything
// else fails the attempt normally (and counts against the step's maxRetries).
// A retry re-runs the whole step, and a step can be hours of agent work. So only the error's own first line and its
// code are read, never the output it quotes: a test log that says "timed out", or a line number like 502, used to
// send a multi-hour step round again.
const TRANSIENT_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);
const TRANSIENT = /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND)\b|socket hang up|fetch failed|\bHTTP 50[0-4]\b|\b50[0-4] (?:Bad Gateway|Service Unavailable|Gateway Time-?out|Internal Server Error)|\b(?:API|secondary) rate limit|rate limit exceeded|(?:connection|connect|request) timed out|temporarily unavailable/i;
export function isTransientError(err) {
  if (TRANSIENT_CODES.has(String(err?.code || err?.cause?.code || ""))) return true;
  const head = String(err?.message || err || "").split("\n")[0].slice(0, 300);
  return TRANSIENT.test(head);
}

const stepFailures = new Map();

/**
 * Count failures of one step of one issue that follow each other with the same error. `alert` is true once, when
 * the count reaches the limit (FACTORY_STEP_FAILURE_ALERT, default 3); a success starts the count again.
 * Every step goes through this, so no step can fail on every pass for hours with nobody told (PR #1437: 365 times).
 * @param {string} key
 * @param {{ ok: boolean, error?: string }} outcome
 * @param {Map<string, { text: string, count: number, since: string, alerted: boolean }>} [map]
 * @param {number} [limit]
 */
export function noteStepOutcome(key, { ok, error = "" }, map = stepFailures, limit = Number(process.env.FACTORY_STEP_FAILURE_ALERT) || 3) {
  if (ok) {
    map.delete(key);
    return { count: 0, alert: false, since: null };
  }
  const text = String(error).replace(/\d+/g, "#").slice(0, 120);
  const cur = map.get(key);
  const next = cur && cur.text === text ? { ...cur, count: cur.count + 1 } : { text, count: 1, since: new Date().toISOString(), alerted: false, tried: [] };
  const alert = next.count >= limit && !next.alerted;
  if (alert) next.alerted = true;
  map.set(key, next);
  if (map.size > 2000) map.delete(map.keys().next().value);
  return { count: next.count, alert, since: next.since, tried: next.tried || [] };
}

/**
 * Try to repair what made a step fail, once per kind of repair in a run of failures. Returns what was done, or null.
 * A pull request's working folder holds nothing that is not pushed, so for the PR pass the folder itself may be
 * dropped; for coding steps only the surroundings are reset (locks, worktree list, ownership).
 */
async function repairAfterFailure(name, input, err, seen, key) {
  if (process.env.FACTORY_STEP_SELF_REPAIR === "false" || !input?.repo || !input?.issue) return null;
  const text = String(err?.message || err);
  const cure = cureFor(text);
  const rung = ladderRung({ count: seen.count, cure, tried: seen.tried });
  if (rung !== "cure" && rung !== "refresh") return null;
  const id = rung === "cure" ? cure.id : "refresh";
  const entry = stepFailures.get(key);
  if (entry) entry.tried = [...(entry.tried || []), id];
  try {
    const { config, repoConfig } = contextFor(input.repo);
    const item = await withStore((s) => s.getItem(input.repo, input.issue));
    const worktreePath = item?.worktreePath || path.join(config.runtime.worktreesDir, `${repoConfig.name}-issue-${input.issue}`);
    const done = await applyCure(id, { basePath: path.join(config.runtime.reposDir, repoConfig.name), worktreesDir: config.runtime.worktreesDir, worktreePath, force: name === "PR Pilot pass" && id === "refresh" });
    await withStore((s) => s.recordEvent(input.repo, input.issue, "step_repair", { step: name, repair: id, applied: done.applied, ...(done.detail ? { detail: done.detail } : {}), error: text.slice(0, 200) })).catch?.(() => {});
    return done.applied ? id : null;
  } catch {
    return null;
  }
}

/** Run a step body: record it on the issue timeline (borrowed from LangGraph's state history) and classify failures. */
export async function asStep(name, input, fn) {
  const started = Date.now();
  const key = `${input?.repo}#${input?.issue}:${name}`;
  try {
    const result = await fn();
    noteStepOutcome(key, { ok: true });
    await recordStepEvent(input, name, "completed", started, result?.status || result?.stage || (typeof result === "string" ? result : undefined));
    return result;
  } catch (err) {
    if (!isTransientError(err)) {
      const seen = noteStepOutcome(key, { ok: false, error: String(err?.message || err) });
      // Before giving up on this attempt: a known error has a known cure, and a second failure resets the working
      // folder's surroundings. When something was repaired the step is tried again in half a minute.
      const repaired = await repairAfterFailure(name, input, err, seen, key);
      if (repaired) {
        await recordStepEvent(input, name, "retrying", started, `repaired (${repaired}): ${String(err?.message || err).slice(0, 150)}`);
        throw new RetryableError(String(err?.message || err), { retryAfter: "30s" });
      }
      if (seen.alert && input?.repo && input?.issue) {
        await withStore((s) => s.recordEvent(input.repo, input.issue, "step_failing", { step: name, count: seen.count, since: seen.since, error: String(err?.message || err).slice(0, 300) })).catch?.(() => {});
        void sendFactoryAlert({ event: "step_failing", repo: input.repo, title: `#${input.issue}: "${name}" has failed ${seen.count} times in a row with the same error`, detail: String(err?.message || err).slice(0, 400), severity: "error" }).catch(() => {});
      }
    }
    await recordStepEvent(input, name, isTransientError(err) ? "retrying" : "failed", started, String(err?.message || err).slice(0, 200));
    if (isTransientError(err)) throw new RetryableError(String(err?.message || err), { retryAfter: "1m" });
    throw err;
  }
}

async function recordStepEvent(input, step, status, started, detail) {
  if (!input?.repo || !input?.issue) return;
  await withStore((s) => s.recordEvent(input.repo, input.issue, "durable_step", { step, status, ms: Date.now() - started, ...(detail ? { detail: String(detail).slice(0, 200) } : {}) })).catch?.(() => {});
}

// Steps run inside the factory process: use its shared state store (no stale cache), else open one.
async function withStore(fn) {
  const shared = globalThis.__vfSharedState;
  if (shared) return fn(shared);
  const store = new StateStore(loadConfig().runtime.stateFile);
  try {
    return await fn(store);
  } finally {
    store.close();
  }
}

const contextFor = (repoFull) => {
  const config = loadConfig();
  return { config, repoConfig: getRepoConfig(config, String(repoFull).split("/").pop()) };
};

/** The owner has not decided yet: record it on the issue's timeline; after 7 days, also alert. */
export async function recordReminder(input, after) {
  await withStore((s) => s.recordEvent(input.repo, input.issue, "reminder", { after, note: `No decision after ${after}` }));
  if (after === "7d") {
    await sendFactoryAlert({ event: "decision_waiting", title: `#${input.issue} has waited 7 days for your decision`, detail: input.title }).catch(() => {});
  }
}

export async function recordDecisionEvent(input, decided) {
  await withStore((s) => s.recordEvent(input.repo, input.issue, "decision", { action: decided?.action || "unknown" }));
}

/** Issues waiting on the owner (each gets one durable decision run). */
export function waitingForOwner(items, repoFull) {
  return items.filter((it) => it.repo === repoFull && (it.stage === "needs_owner_approval" || it.stage === "blocked") && !it.deferred && !it.redesigning);
}

// ---- after-merge workflow steps ----

/** Merged issues whose follow-up is not yet owned by a durable run. */
export function mergedAwaitingFollowUp(items, repoFull) {
  return items.filter((it) => it.repo === repoFull && (it.stage === "merged" || it.stage === "monitoring_deploy") && it.prNumber && !it.durableAfterMerge);
}

/** One pass of PR Pilot's after-merge logic for this issue only; returns the issue's stage afterwards. */
export async function followUpMergedIssue(input) {
  return asStep("after-merge check", input, () => _followUpMergedIssue(input));
}
async function _followUpMergedIssue(input) {
  const { config, repoConfig } = contextFor(input.repo);
  const { followUpAfterMerge } = await import("./shepherd.mjs");
  const { createLogger } = await import("./logger.mjs");
  return withStore(async (state) => {
    await followUpAfterMerge({ config, repoConfig, state, logger: createLogger({ service: "durable-after-merge", repo: input.repo, issue: input.issue }), onlyIssues: new Set([input.issue]) });
    return state.getItem(input.repo, input.issue)?.stage || "unknown";
  });
}

/** When the after-deploy checks are due (null when there are none pending). */
export async function afterDeployDue(input) {
  return withStore((s) => {
    const it = s.getItem(input.repo, input.issue);
    return it?.postDeployCheck?.status === "pending" ? it.postDeployCheck.dueAt || null : null;
  });
}

export async function runAfterDeploy(input) {
  return asStep("after-deploy checks", input, () => _runAfterDeploy(input));
}
async function _runAfterDeploy(input) {
  const { config, repoConfig } = contextFor(input.repo);
  const { runPostDeployChecks } = await import("./post-deploy-checks.mjs");
  await withStore(async (state) => {
    const item = state.getItem(input.repo, input.issue);
    if (item?.postDeployCheck?.status === "pending") await runPostDeployChecks({ config, repoConfig, state, item });
  });
}

export async function reportAfterMergeStuck(input, stage) {
  await withStore((s) => s.recordEvent(input.repo, input.issue, "after_merge_stuck", { stage }));
  await sendFactoryAlert({ event: "after_merge_stuck", title: `#${input.issue}: no deploy result 12 hours after merging PR #${input.pr}`, detail: `Last stage: ${stage}` }).catch(() => {});
}

// ---- issue pipeline step ----

/** The whole existing pipeline for one issue, with the scheduler's CLI choice; returns its (serializable) result. */
/** @param {{ repo: string, issue: number, epic: number | null, runtime?: Record<string, string> }} input @param {{ stopAfter?: string | null }} [opts] */
const STEP_NAMES = { implemented: "implement", gate_a_passed: "gate A", gate_b_reviewed: "review", rework_done: "rework" };
/**
 * @param {{ repo: string, issue: number, epic: number | null, runtime?: Record<string, string> }} input
 * @param {{ stopAfter?: string | null, startCycle?: number, stepName?: string | null }} [opts]
 */
export async function runIssuePipelineStep(input, { stopAfter = null, startCycle = 1, stepName = null } = {}) {
  return asStep(stepName || STEP_NAMES[stopAfter] || "verify and publish", input, () => _runIssuePipelineStep(input, { stopAfter, startCycle }));
}
/** @param {{ repo: string, issue: number, epic: number | null, runtime?: Record<string, string> }} input @param {{ stopAfter?: string | null }} [opts] */
async function _runIssuePipelineStep(input, { stopAfter = null, startCycle = 1 } = {}) {
  // A step delivered again after a crash is an interrupted step (like a graceful stop): a Gate B rework then continues
  // on its recorded defect list with the fixer's partial edits, instead of starting the gates over.
  let attempt = 1;
  try {
    attempt = Number(getStepMetadata()?.attempt) || 1;
  } catch {}
  if (attempt > 1) await withStore((s) => s.upsertItem(input.repo, input.issue, { interruptedAt: new Date().toISOString() }));
  const { config, repoConfig } = contextFor(input.repo);
  // Paused by the owner: the step ends at once and the run with it; the issue keeps its stage and its saved work,
  // and is picked up again in the normal order when work is resumed.
  if (isPaused(config.runtime.stateFile)) return { status: "paused", issue: input.issue };
  Object.assign(config.runtime, input.runtime || {});
  const { fetchSingleIssue } = await import("./github.mjs");
  const { processSingleIssue } = await import("./orchestrator.mjs");
  const { createLogger } = await import("./logger.mjs");
  const names = (labels = []) => labels.map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean);
  const issue = await fetchSingleIssue(repoConfig.owner, repoConfig.name, input.issue);
  const epic = input.epic ? await fetchSingleIssue(repoConfig.owner, repoConfig.name, input.epic).catch(() => null) : null;
  // Work outside the epic in focus gives its slot back when that epic has work waiting (once; its work is saved).
  const yielded = await yieldToFocus({ input, config, repoConfig }).catch(() => null);
  if (yielded) return yielded;
  return withStore(async (state) => {
    const res = await processSingleIssue({
      config,
      repoConfig,
      epic: epic ? { ...epic, labels: names(epic.labels) } : null,
      issue: { ...issue, labels: names(issue.labels) },
      state,
      logger: createLogger({ service: "durable-issue", repo: input.repo, issue: input.issue }),
      stopAfter,
      startCycle,
    });
    return JSON.parse(JSON.stringify(res ?? {}));
  });
}

let focusMembersCache = { at: 0, epic: 0, members: [] };
/** The epic in focus (from focus.json next to the state file), or null. */
function focusEpicNumber(config) {
  try {
    const focus = JSON.parse(fs.readFileSync(path.join(path.dirname(config.runtime.stateFile), "focus.json"), "utf8"));
    return Number(focus?.epic) || null;
  } catch {
    return null;
  }
}
async function yieldToFocus({ input, config, repoConfig }) {
  const focusEpic = focusEpicNumber(config);
  if (!focusEpic || Number(input.epic) === focusEpic) return null;
  const { fetchEpicWithSubIssues, commentOnIssue } = await import("./github.mjs");
  const { getLiveAgentsSnapshot, usedBuildSlots, finishIssuePipeline } = await import("./drivers/stream-tracker.mjs");
  const { shouldYieldToFocus } = await import("./focus.mjs");
  const { parkedLabelsFor } = await import("./parking.mjs");
  const { saveCheckpoint } = await import("./checkpoint.mjs");
  if (focusMembersCache.epic !== focusEpic || Date.now() - focusMembersCache.at > 5 * 60_000) {
    const loaded = await fetchEpicWithSubIssues(repoConfig.owner, repoConfig.name, focusEpic);
    focusMembersCache = { at: Date.now(), epic: focusEpic, members: loaded?.subIssues || [] };
  }
  return withStore(async (state) => {
    const items = (state.listItems?.() || []).filter((it) => it.repo === input.repo);
    const item = state.getItem(input.repo, input.issue) || null;
    const pipelines = getLiveAgentsSnapshot().pipelines || [];
    const live = new Set(pipelines.filter((p) => p.repo === input.repo && p.issueNumber !== input.issue).map((p) => p.issueNumber));
    // This issue's own slot counts as used: it is about to take it.
    const used = usedBuildSlots({ pipelines: pipelines.filter((p) => p.issueNumber !== input.issue), stageOf: (p) => state.getItem(p.repo, p.issueNumber)?.stage }) + 1;
    const verdict = shouldYieldToFocus({
      issueNumber: input.issue,
      item,
      focusEpic,
      members: focusMembersCache.members,
      items,
      live,
      labels: config.labels,
      parkedLabels: parkedLabelsFor(repoConfig, config?.runtime?.stateFile),
      slots: { used, max: Number(config.runtime.concurrency) || 2 },
    });
    if (!verdict.yield) return null;
    const worktreePath = path.join(config.runtime.worktreesDir, `${repoConfig.name}-issue-${input.issue}`);
    const saved = fs.existsSync(worktreePath) ? await saveCheckpoint({ worktreePath, issueNumber: input.issue }).catch(() => null) : null;
    state.upsertItem(input.repo, input.issue, {
      yieldedToFocus: focusEpic,
      yieldedAt: new Date().toISOString(),
      ...(saved?.saved ? { checkpointSha: saved.sha, checkpointAt: new Date().toISOString(), checkpointOnGithub: Boolean(saved.pushed) } : {}),
    });
    state.recordEvent(input.repo, input.issue, "yielded_to_focus", { focusEpic, waiting: verdict.waiting });
    finishIssuePipeline(input.repo, input.issue);
    await commentOnIssue(repoConfig.owner, repoConfig.name, input.issue, `### Paused for the focus epic\n\nEpic #${focusEpic} is in focus and has work waiting for a build slot (${(verdict.waiting || []).map((n) => `#${n}`).join(", ")}), so this issue gave its slot back. Its work is saved and it continues by itself when the focus epic has nothing left to start.`).catch(() => {});
    return { status: "yielded_to_focus", issue: input.issue, focusEpic, waiting: verdict.waiting };
  });
}

// ---- PR Pilot steps ----

/** Open factory PRs not yet owned by a durable PR Pilot run. */
/**
 * Items marked as owned by a durable run. The mark has to be checked against the run: when the run failed, was
 * cancelled, or its database was recreated, the mark stayed and the regular pass skipped the item for good.
 * @param {any[]} items
 * @param {string} repoFull
 */
export function durablyOwnedItems(items, repoFull) {
  const out = [];
  for (const it of items) {
    if (it.repo !== repoFull || !it.prNumber) continue;
    if (it.durablePrPilot && (it.stage === "pr_open" || it.stage === "ready_for_review")) out.push({ item: it, kind: "prPilot" });
    if (it.durableAfterMerge && (it.stage === "merged" || it.stage === "monitoring_deploy")) out.push({ item: it, kind: "afterMerge" });
  }
  return out;
}

/** True when a looked-up run status means nothing is running for the item. Unknown (null) is never treated as dead. */
export function ownerRunIsGone(status) {
  return ["none", "completed", "failed", "cancelled", "canceled"].includes(String(status ?? "unknown"));
}

export function openPrsAwaitingPilot(items, repoFull) {
  return items.filter((it) => it.repo === repoFull && (it.stage === "pr_open" || it.stage === "ready_for_review") && it.prNumber && !it.durablePrPilot);
}

/** One PR Pilot pass for this PR only (CI fixes, reviews, rebuilds, merge); returns "open", "merged" or "closed". */
export async function pilotPrOnce(input) {
  return asStep("PR Pilot pass", input, () => _pilotPrOnce(input));
}
async function _pilotPrOnce(input) {
  const { config, repoConfig } = contextFor(input.repo);
  if (isPaused(config.runtime.stateFile)) return "open";
  const { shepherdOpenPrs } = await import("./shepherd.mjs");
  const { fetchPrDetails } = await import("./github.mjs");
  const { createLogger } = await import("./logger.mjs");
  await withStore((state) => shepherdOpenPrs({ config, repoConfig, state, logger: createLogger({ service: "durable-pr-pilot", repo: input.repo, issue: input.issue }), onlyPrs: new Set([input.pr]) }));
  const pr = await fetchPrDetails(repoConfig.owner, repoConfig.name, input.pr).catch(() => null);
  return pr?.state === "MERGED" ? "merged" : pr?.state === "CLOSED" ? "closed" : "open";
}

/** The durable PR Pilot run ended: the PR is no longer owned by it. */
export async function releasePrPilot(input) {
  await withStore((s) => s.upsertItem(input.repo, input.issue, { durablePrPilot: false }));
}

// ---- crash-recovery self-test ----
const selfTestFile = () => path.join(path.dirname(loadConfig().runtime.stateFile), "durable-selftest.json");
function readSelfTests() {
  try {
    return JSON.parse(fs.readFileSync(selfTestFile(), "utf8"));
  } catch {
    return {};
  }
}
function updateSelfTest(id, fn) {
  const all = readSelfTests();
  all[id] = fn(all[id] || { slowAttempts: 0, finishes: 0, done: false });
  writeJsonAtomic(selfTestFile(), all);
}
export async function selfTestSlowStep(input) {
  updateSelfTest(input.id, (t) => ({ ...t, slowAttempts: t.slowAttempts + 1, startedAt: t.startedAt || new Date().toISOString() }));
  await new Promise((r) => setTimeout(r, input.seconds * 1000));
}
export async function selfTestFinish(input) {
  updateSelfTest(input.id, (t) => ({ ...t, finishes: t.finishes + 1, done: true, doneAt: new Date().toISOString() }));
}
export function selfTestStatus(id) {
  return readSelfTests()[id] || null;
}
