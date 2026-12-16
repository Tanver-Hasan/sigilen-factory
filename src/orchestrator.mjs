import { orderedEpics, pinnedStartable, readEpicOrder } from "./epic-order.mjs";
import { negotiateContract } from "./contract.mjs";
import { criteriaFromBrief, criteriaPromptBlock, materializeCriteria, mergeStatuses } from "./criteria.mjs";
import { threatModelPaths } from "./threat-model-merge.mjs";
import { pullRequestState } from "./github.mjs";
import { brokenWorktrees } from "./self-heal.mjs";
import { keepPlanOffProtectedFiles } from "./finding-check.mjs";
import { isPaused } from "./pause.mjs";
import { bestImplementerForPackages, classifyBlock } from "./evals.mjs";
import os from "node:os";
import { ensureWarmWorktrees } from "./worktree.mjs";
import { failureSummary, recordFailure, shouldStop } from "./fingerprints.mjs";
import { groundworkActions, groundworkPlan } from "./groundwork.mjs";
import { ensureMainWorktree } from "./main-worktree.mjs";
import { parkedBy, parkedLabelsFor } from "./parking.mjs";
import { checkpointRef, deleteCheckpoint, restoreCheckpoint, saveCheckpoint } from "./checkpoint.mjs";
import { LEASE_HOLDER } from "./state.mjs";
import { runCmdOrThrow } from "./exec.mjs";
import { countRules, postBugbotStatus, projectRules, semgrepRuleCount } from "./project-rules.mjs";
import { runInSandbox } from "./drivers/sandbox.mjs";
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { sendFactoryAlert } from "./alerts.mjs";
import { renderPrompt } from "./config.mjs";
import { buildContextPack } from "./context-pack.mjs";
import { runCmd } from "./exec.mjs";
import { invokeAgent, selectDistributedDrivers } from "./drivers/index.mjs";
import {
  finishIssuePipeline,
  getLiveAgentsSnapshot,
  startIssuePipeline,
  syncPipelinesWithTrackedItems,
  dropQuietCards,
  updateIssuePipeline,
  usedBuildSlots,
} from "./drivers/stream-tracker.mjs";

// Process-wide claim set shared across all concurrent runFactoryPass() calls
// (boot-resume, manual Resume, Approve, Run Next, cron) so two passes can never
// pick the same issue while the first is still syncing git/GitHub.
const globallyClaimedIssues = new Set();

export function reserveGlobalIssueClaim(repoFull, issueNumber) {
  if (!repoFull || !Number.isInteger(issueNumber) || issueNumber <= 0) return false;
  const key = `${repoFull}#${issueNumber}`;
  if (globallyClaimedIssues.has(key)) return false;
  globallyClaimedIssues.add(key);
  return true;
}

export function releaseGlobalIssueClaim(repoFull, issueNumber) {
  if (!repoFull || !Number.isInteger(issueNumber) || issueNumber <= 0) return;
  globallyClaimedIssues.delete(`${repoFull}#${issueNumber}`);
}

export function isGloballyClaimed(repoFull, issueNumber) {
  return globallyClaimedIssues.has(`${repoFull}#${issueNumber}`);
}

/** Issues of this repository that some pass in this process holds a claim on right now. */
export function globalClaimCount(repoFull) {
  let n = 0;
  for (const key of globallyClaimedIssues) if (key.startsWith(`${repoFull}#`)) n += 1;
  return n;
}

/**
 * Is there room for one more build, counted across every pass in the process? Each pass used to size itself from
 * the slots free when it began. After the restart of 30 Nov a boot pass (3 free) and a webhook pass started 28
 * seconds later (2 free) both claimed, and five builds ran with three slots. The count is taken after the claim is
 * reserved, so two passes cannot both take the last slot.
 * @param {{ claimed: number, codingPipelines?: number, cap: number }} input
 */
export function withinBuildSlots({ claimed, codingPipelines = 0, cap }) {
  return Math.max(claimed, codingPipelines) <= Math.max(1, Number(cap) || 1);
}
import {
  extractFinalJson,
  formatGateASummary,
  formatVerifierMarkdown,
  isInfraGateFailure,
  runGateA,
  runGateB,
  semgrepRuleSummary,
  revertProtectedGuides,
  protectedForIssue,
} from "./gates.mjs";
import {
  createIssue,
  closeIssue,
  editIssueBody,
  fetchIssueForUpdate,
  setCommitStatus,
  closePullRequest,
  commentOnIssue,
  createPullRequest,
  editIssueLabels,
  editPullRequestBody,
  fetchEpicWithSubIssues,
  fetchIssueComments,
  fetchIssueStates,
  fetchOpenEpics,
  fetchOpenIssuesByLabel,
  fetchSingleIssue,
  markPullRequestReady,
  linkSubIssue,
  findIssuesByMarker,
} from "./github.mjs";
import { extractLessonMetadata, LessonsAndEvalsStore } from "./lessons.mjs";
import { checkIssueReadiness, clarifyUnclearIssue } from "./planner.mjs";
import { BRIEF_MARKER, briefPaths, briefReviewStats, buildTaskBrief, inBriefHoldout, scoreBrief, taskBriefEnabled, withTaskBrief } from "./task-brief.mjs";
import { remediationSection } from "./remediation.mjs";
import { researchContextFor } from "./past-work.mjs";
import { failureBeyondReach, mainBrokenIssue, mainBrokenMarker } from "./gate-a-reach.mjs";
import { systemicFailures } from "./bottlenecks.mjs";
import { factoryBuildId, researchBlockedIssues, retryFactoryFaults, unblockResearchEnabled } from "./unblock-research.mjs";
import { buildResearchRuntimeConfig, getProjectKnowledge, refreshCuratedKnowledge, takeResearchBudget } from "./project-knowledge.mjs";
import { blockCause } from "./ops.mjs";
import { recordPapercuts } from "./papercuts.mjs";
import { archiveBranchName, fetchPrDetails, keepCommitOnBranch, ownersOwnText, rerunFailedRuns } from "./github.mjs";
import { parseDependencies, planBacklog, selectModelTier } from "./scheduler.mjs";
import { beginAttempt, listAttempts, rankDriversByEvidence, setOutcome, updateAttempt } from "./evals.mjs";
import { raceAttempts } from "./race.mjs";
import { scanDiffSecurity } from "./security-gate.mjs";
import { recordReplayCandidate, summarizeTrajectory } from "./replay-candidates.mjs";
import { failureContext } from "./failure-context.mjs";
import { runMechanicalFix } from "./mechanical-fix.mjs";
import { isBugIssue, triageBug } from "./bug-triage.mjs";
import { readAgentOutputs } from "./logger.mjs";
import { shepherdOpenPrs } from "./shepherd.mjs";
import { isTrustedAuthor, sanitizeUntrustedText } from "./untrusted-text.mjs";
import {
  commitAndPush,
  clearBrokenWorktree,
  createIssueWorktree,
  ensureWorkerOwnership,
  mergeDefaultBranchIfBehind,
  getDiffSummary,
  gitAuthArgs,
  releaseIssueWorktree,
  removeIssueWorktree,
} from "./worktree.mjs";

export async function loadBacklogPlan({
  config,
  repoConfig,
  epicNumber,
  requireQueuedLabel,
  activeIssues = [],
  state = null,
  parkedLabels = [],
}) {
  let epic = null;
  let issues = [];

  if (epicNumber) {
    const res = await fetchEpicWithSubIssues(repoConfig.owner, repoConfig.name, epicNumber);
    epic = res.epic;
    issues = res.subIssues;
  } else {
    issues = await fetchOpenIssuesByLabel(
      repoConfig.owner,
      repoConfig.name,
      config.labels.queued
    );
  }

  const depNumbers = [];
  for (const issue of issues) {
    for (const d of parseDependencies(issue.body, issue.number)) depNumbers.push(d);
  }
  const issueStates = applyPendingDeploys(
    await fetchIssueStates(repoConfig.owner, repoConfig.name, depNumbers),
    state,
    `${repoConfig.owner}/${repoConfig.name}`
  );

  const inProgressIssues = issues.filter((i) =>
    (i.labels ?? []).includes(config.labels.inProgress)
  );
  const combinedActive = [...inProgressIssues, ...activeIssues];

  const plan = planBacklog({
    parkedLabels,
    issues,
    issueStates,
    labelsConfig: config.labels,
    requireQueuedLabel: Boolean(requireQueuedLabel),
    activeIssues: combinedActive,
  });

  return { epic, issues, issueStates, plan };
}

export function computeDiffHash(diffText) {
  return crypto.createHash("sha256").update(String(diffText || ""), "utf8").digest("hex");
}

export function hashDiffSummary(diffSummary) {
  if (!diffSummary) return "";
  // Content-addressed evidence: the full diff (not the 80k-char prompt excerpt) plus the runtime that produced the gate
  // results. A different Node version, or any byte of the change, means the recorded Gate A/B results are not reused.
  if (diffSummary.contentHash) return computeDiffHash(`${diffSummary.contentHash}\0${process.version}`);
  return computeDiffHash(`${(diffSummary.changedFiles || []).join("\n")}\0${diffSummary.diff || ""}`);
}

/** Acceptance criteria and packages an issue names; large past FACTORY_LARGE_ISSUE_CRITERIA (8) or _PACKAGES (3). */
export function issueSize(body) {
  const text = String(body || "");
  const section = (text.match(/#+\s*acceptance criteria[\s\S]*?(?=\n#+\s|$)/i) || [""])[0];
  const criteria = (section.match(/^\s*[-*]\s+(\[[ xX]\]\s+)?\S/gm) || []).length;
  const packages = new Set((text.match(/packages\/[a-z0-9-]+/gi) || []).map((p) => p.toLowerCase())).size;
  const maxCriteria = Number(process.env.FACTORY_LARGE_ISSUE_CRITERIA) || 8;
  const maxPackages = Number(process.env.FACTORY_LARGE_ISSUE_PACKAGES) || 3;
  return { criteria, packages, large: criteria > maxCriteria || packages > maxPackages };
}

/**
 * Effort by stage: mechanical Gate A failures (lint, format, typecheck, migration numbering) go to the fast tier; test,
 * threat-model and audit failures need judgment and get the issue's tier (at least standard). #1129's fast-tier fixer
 * rewrote a guard test into an assertion that could never pass.
 */
export function fixerTierFor(failedStep, issueTier = "standard") {
  // Several failing checks: the fixer needs the effort of the hardest one.
  if (Array.isArray(failedStep)) {
    const tiers = failedStep.map((s) => fixerTierFor(s, issueTier));
    return tiers.includes("high") ? "high" : tiers.includes("standard") ? "standard" : "fast";
  }
  const name = String(failedStep?.name || "");
  if (/lint|format|fmt|typecheck|migration-numbers/i.test(name)) return "fast";
  return issueTier === "high" ? "high" : "standard";
}

/**
 * The fixer's account of a failed Gate A run: every failing check with its output, not only the first.
 * @param {Array<{ name: string, passed: boolean, output?: string }>} failed
 * @param {(step: any) => string} [extra] added under each check (failure context, remediation)
 */
export function gateAFailureDetails(failed, extra = () => "") {
  if (!failed.length) return "Unknown Gate A failure";
  const share = Math.max(1500, Math.floor(9000 / failed.length));
  const parts = failed.map((s) => {
    const out = String(s.output || "(no output captured)");
    const body = [out.length > share ? `...${out.slice(-share)}` : out, extra(s)].filter(Boolean).join("\n\n");
    return failed.length === 1 ? body : `### Failing check: ${s.name}\n\n${body}`;
  });
  return failed.length === 1 ? parts[0] : `${failed.length} checks fail. Fix all of them in this one pass:\n\n${parts.join("\n\n")}`;
}

/** True when every CLI in the verifier chain is in a cooldown right now. */
export function noVerifierAvailable(config, state) {
  const chain = [config.runtime.verifierDriver, ...String(config.runtime.verifierFailover || "").split(",")].map((d) => String(d || "").trim()).filter(Boolean);
  if (chain.length === 0 || typeof state?.isDriverCoolingDown !== "function") return false;
  return chain.every((d) => state.isDriverCoolingDown(d));
}

/** True when every CLI in the implementer chain is in a cooldown right now. */
export function noImplementerAvailable(config, state) {
  const chain = [config.runtime.implementerDriver, ...String(config.runtime.implementerFailover || "").split(",")].map((d) => String(d || "").trim()).filter(Boolean);
  if (chain.length === 0 || typeof state?.isDriverCoolingDown !== "function") return false;
  return chain.every((d) => state.isDriverCoolingDown(d));
}

/** The implementer chain without the CLIs to avoid (unchanged when that would leave none). */
export function implementerChainWithout(runtime, avoid = []) {
  const chain = [runtime.implementerDriver, ...String(runtime.implementerFailover || "").split(",")].map((d) => String(d || "").trim()).filter(Boolean);
  const kept = chain.filter((d) => !avoid.includes(d));
  return kept.length > 0 ? { ...runtime, implementerDriver: kept[0], implementerFailover: kept.slice(1).join(",") } : runtime;
}

/** Weighted size of a Gate B rejection: blockers 3, majors 2, others 1, plus each failed criterion. */
export function verdictDefectScore(verdict) {
  const weight = { blocker: 3, major: 2 };
  const defects = (verdict?.defects || []).reduce((n, d) => n + (weight[String(d?.severity || "").toLowerCase()] || 1), 0);
  const failed = (verdict?.criteria || []).filter((c) => /^fail$/i.test(String(c?.status || c?.result || ""))).length;
  return defects + failed;
}

/** The rework plan as instructions for an agent (and for the issue comment). */
export function formatReworkPlan(plan) {
  const list = (xs) => (Array.isArray(xs) && xs.length ? xs.map((x) => `- ${x}`).join("\n") : "- (none listed)");
  return [`**Root cause:** ${plan.rootCause || "(not stated)"}`, "", "**Every instance:**", list(plan.instances), "", `**Approach:** ${plan.approach || "(not stated)"}`, "", "**Tests (fail before, pass after):**", list(plan.tests), ...(plan.threatModel ? ["", `**Threat model:** ${plan.threatModel}`] : [])].join("\n");
}

/**
 * Threat-model entries the verifier says are not mitigated, but which threats.json marks "mitigated" with no gaps:
 * each becomes a finding for the fixer (deterministic, no tokens).
 */
export function threatModelConsistencyDefects(worktreePath, verdict) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(path.join(worktreePath, threatModelPaths(worktreePath).json), "utf8"));
  } catch {
    return [];
  }
  const entries = Array.isArray(doc) ? doc : Array.isArray(doc?.threats) ? doc.threats : [];
  const failing = [...(verdict?.criteria || []).filter((c) => /^fail$/i.test(String(c?.status || c?.result || ""))), ...(verdict?.defects || [])]
    .map((x) => `${x?.criterion || ""} ${x?.evidence || ""} ${x?.issue || ""}`)
    .join("\n");
  const cited = new Set(failing.match(/\b[A-Z]{2,3}-\d{1,3}\b/g) || []);
  return entries
    .filter((e) => cited.has(String(e?.id || "")) && /^mitigated$/i.test(String(e?.status || "")) && !(Array.isArray(e?.gaps) ? e.gaps.length : String(e?.gaps || "").trim()))
    .map((e) => ({
      severity: "major",
      file: threatModelPaths(worktreePath).json,
      issue: `${e.id} is marked mitigated with no gaps, but the verifier says it is not mitigated: list the remaining gap, or fix the code and prove it with a test`,
    }));
}

export function resolveResumeStage({ resumed, existingItem, currentDiffHash, changedFilesCount }) {
  if (!resumed || !existingItem || !changedFilesCount) return "implementing";
  if (existingItem.stage === "approved" || existingItem.stage === "needs_owner_approval") {
    return "implementing";
  }
  // A Gate B pass sealed to this exact content: publish without reviewing again.
  if (existingItem.gateBPassedHash && existingItem.gateBPassedHash === currentDiffHash && existingItem.gateBPassedVerdict && typeof existingItem.gateBPassedVerdict === "object") {
    return "gate_b_passed";
  }
  if (
    existingItem.stage === "gate_b_rework" &&
    existingItem.gateBVerdict &&
    typeof existingItem.gateBVerdict === "object" &&
    // Unchanged diff, or a fixer interrupted mid-rework (redeploy/restart): its partial edits change the diff, but it
    // must continue on the same Gate B defects rather than start the gates over.
    ((existingItem.gateBDiffHash && existingItem.gateBDiffHash === currentDiffHash) || existingItem.interruptedAt)
  ) {
    return "gate_b_rework";
  }
  if (
    existingItem.stage === "gate_a_passed" &&
    existingItem.gateADiffHash &&
    existingItem.gateADiffHash === currentDiffHash
  ) {
    return "gate_b";
  }
  if (existingItem.implCompleted) {
    return "gate_a";
  }
  return "implementing";
}

const RESUMABLE_STAGE_PRIORITY = {
  gate_b_rework: 0,
  gate_a_passed: 1,
  implementing: 2,
  paused_rate_limit: 3,
  approved: 4,
  queued: 5,
};

/**
 * Started work to finish. An issue whose pull request was closed to be rebuilt on the latest main goes back to
 * "queued", but it is not new work: it has a reviewed change kept on an archive branch. With a strict focus it was
 * treated as new work outside the epic and never started (five Org and platform issues sat idle with every slot
 * free after the rebuilds of 30 Nov). A plain queued issue is not started work.
 */
export function isStartedItem(item) {
  if (!item || !(item.stage in RESUMABLE_STAGE_PRIORITY)) return false;
  if (item.stage === "queued") return Boolean(item.rebuiltFromPr || item.previousWork);
  return true;
}

/**
 * Find interrupted / paused items that are NOT currently running in a live pipeline
 * so "Run Next" always resumes existing work before claiming brand-new backlog items.
 */
export function findInterruptedResumableIssues({
  repoFull,
  issues = [],
  state,
  labelsConfig = {},
  activePipelineIssues = null,
}) {
  const runningSet =
    activePipelineIssues instanceof Set
      ? activePipelineIssues
      : new Set(
          (getLiveAgentsSnapshot().pipelines || [])
            .filter((p) => !repoFull || p.repo === repoFull)
            .map((p) => p.issueNumber)
        );

  const issueByNumber = new Map(issues.map((i) => [i.number, i]));
  const candidates = [];

  for (const item of state?.listItems?.() || []) {
    if (repoFull && item.repo !== repoFull) continue;
    if (item.deferred) continue;
    if (!isStartedItem(item)) continue;
    if (runningSet.has(item.issueNumber)) continue;

    const ghIssue = issueByNumber.get(item.issueNumber);
    if (!ghIssue) continue;
    if (String(ghIssue.state || "OPEN").toUpperCase() !== "OPEN") continue;
    if (ghIssue.hasOpenPr) continue;

    const labels = ghIssue.labels ?? [];
    if (labelsConfig.blocked && labels.includes(labelsConfig.blocked)) continue;
    if (labelsConfig.needsApproval && labels.includes(labelsConfig.needsApproval)) continue;

    candidates.push({
      issue: ghIssue,
      stage: item.stage,
      priority: RESUMABLE_STAGE_PRIORITY[item.stage],
      // Work already done on it: an implemented change, or lines changed so far.
      progress: (item.implCompleted ? 1_000_000 : 0) + (Number(item.linesChanged) || 0),
      createdAt: item.createdAt || item.updatedAt || "",
    });
  }

  // Finish what is started: by stage (closest to a pull request first), then the issue with the most work already
  // done, then the one that has waited longest. (It used to be the most recently updated first, so an old issue with
  // most of its work done could wait for days behind newer ones.)
  candidates.sort(
    (a, b) => a.priority - b.priority || (b.progress > 0 ? 1 : 0) - (a.progress > 0 ? 1 : 0) || String(a.createdAt).localeCompare(String(b.createdAt))
  );
  return candidates.map((c) => c.issue);
}

/**
 * Started issues that are not part of the epic being worked on (so the epic's issue list does not include them):
 * their GitHub issues, oldest first, so a free slot finishes them before it starts anything new.
 * @returns {Promise<any[]>}
 */
export async function loadStartedOutsideEpic({ repoConfig, state, knownNumbers = new Set(), limit = 6, fetchIssue = fetchSingleIssue }) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const started = (state?.listItems?.() || [])
    // An early draft pull request is the factory's own work in progress, not a pull request in review: an issue with
    // one is still started work. Excluding it left #1092 and #1093 in implementing and Gate B rework after a restart.
    .filter((it) => it.repo === repoFull && !it.deferred && isStartedItem(it) && (!it.prNumber || it.draftPr) && !knownNumbers.has(it.issueNumber))
    .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")))
    .slice(0, limit);
  const issues = await Promise.all(started.map((it) => Promise.resolve(fetchIssue(repoConfig.owner, repoConfig.name, it.issueNumber)).catch(() => null)));
  return issues.filter(Boolean);
}

/** Interrupted items to resume after a restart. Deferred items stay out until an engineer returns them. */
export function selectBootResumeItems(items = [], limit = 1) {
  return [...items]
    .filter(
      (item) =>
        !item?.deferred &&
        Number.isInteger(item?.issueNumber) &&
        isStartedItem(item) &&
        item.stage !== "approved"
    )
    .sort(
      (a, b) =>
        RESUMABLE_STAGE_PRIORITY[a.stage] - RESUMABLE_STAGE_PRIORITY[b.stage] ||
        String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""))
    )
    .slice(0, Math.max(0, limit));
}

export function deployFreesCapacity(outcomes = []) {
  return outcomes.some((outcome) => outcome?.action === "deployed");
}

let durableIssueRunner = null;
/** Set by the app when durable workflows are on: claimed issues then run as durable workflow runs. */
export function setDurableIssueRunner(fn) {
  durableIssueRunner = fn;
}
export const runIssue = (args) => {
  // One owner per issue: do not start a second run (durable or direct) while another holds the issue's lease. Starting
  // and bouncing ended durable runs as "already running" and made issues look claimed and abandoned (#1155 / PR #1335).
  const repoFull = `${args.repoConfig.owner}/${args.repoConfig.name}`;
  const holder = args.state?.leaseHolder?.(repoFull, args.issue.number);
  if (holder) {
    args.logger?.info?.("issue_start_skipped_leased", { issue: args.issue.number, holder });
    return Promise.resolve({ status: "already_running", issue: args.issue.number });
  }
  return durableIssueRunner ? durableIssueRunner(args) : processSingleIssue(args);
};

const ISSUE_LOCKS = new Set();

/** One run per issue at a time (the scheduled run, Run Next and webhook-triggered runs can overlap). */
export async function processSingleIssue(args) {
  const key = `${args.repoConfig.owner}/${args.repoConfig.name}#${args.issue.number}`;
  if (ISSUE_LOCKS.has(key)) {
    args.logger?.warn?.("issue_already_running", { issue: args.issue.number });
    return { status: "already_running", issue: args.issue.number };
  }
  // A lease in the shared state database, so a second process or machine never works the same issue.
  const holder = LEASE_HOLDER;
  const repoFull = `${args.repoConfig.owner}/${args.repoConfig.name}`;
  if (args.state?.acquireLease && !args.state.acquireLease(repoFull, args.issue.number, holder)) {
    args.logger?.warn?.("issue_leased_elsewhere", { issue: args.issue.number });
    return { status: "already_running", issue: args.issue.number };
  }
  const renew = args.state?.acquireLease ? setInterval(() => args.state.acquireLease(repoFull, args.issue.number, holder), 30 * 60_000) : null;
  renew?.unref?.();
  ISSUE_LOCKS.add(key);
  try {
    return await processSingleIssueUnlocked(args);
  } finally {
    ISSUE_LOCKS.delete(key);
    if (renew) clearInterval(renew);
    args.state?.releaseLease?.(repoFull, args.issue.number, holder);
  }
}

async function processSingleIssueUnlocked({ config, repoConfig, epic, issue, state, logger, stopAfter = null, startCycle = 1 }) {
  // Strip text GitHub hides from humans but agents read in full (prompt-injection carrier).
  issue = { ...issue, body: sanitizeUntrustedText(issue.body) };
  const runItem = state.getItem(`${repoConfig.owner}/${repoConfig.name}`, issue.number) || {};
  // No capacity, no claim: when every implementer CLI is paused (rate limit, credits), leave the issue in the queue
  // untouched instead of claiming it, failing over through paused CLIs and pausing it again.
  // Implemented work resumes at the gates: it needs a free verifier (Gate B) instead of an implementer.
  if (runItem.implCompleted ? noVerifierAvailable(config, state) : noImplementerAvailable(config, state)) {
    logger?.info?.("issue_not_claimed_no_capacity", { issue: issue.number });
    return { status: "no_capacity", issue: issue.number };
  }
  // Idempotent publish: a step delivered again after its PR was opened (crash before the step completed) must not
  // start the issue over. PR Pilot owns the issue from here.
  if (runItem.prNumber && ["pr_open", "ready_for_review", "merge_queued", "merged", "monitoring_deploy", "deployed"].includes(runItem.stage)) {
    logger?.info?.("pipeline_already_published", { issue: issue.number, pr: runItem.prNumber, stage: runItem.stage });
    return { status: "pr_open", issue: issue.number, prNumber: runItem.prNumber, prUrl: runItem.prUrl || null };
  }
  const autoRetryPlan = runItem.retryPlan;
  // After a loop: skip the CLI(s) that looped on this issue (when another is configured) and pass the loop as a hint.
  if (Array.isArray(runItem.avoidDrivers) && runItem.avoidDrivers.length > 0) config = { ...config, runtime: implementerChainWithout(config.runtime, runItem.avoidDrivers) };
  // Large issues ship as a verified core slice plus follow-ups: smaller changes pass Gate B faster (live: implement p90
  // 5.7 h, Gate B p90 5.4 h). The implementer's split_off turns the rest into follow-up issues.
  const size = issueSize(issue.body || "");
  if (size.large && !runItem.sizeHintGiven) {
    issue = { ...issue, body: `${issue.body || ""}\n\n## Size note from the factory\n\nThis issue is large (${size.criteria} acceptance criteria across ${size.packages} packages). Implement a coherent core slice that fully satisfies the most important criteria, with tests, and list the rest in \`split_off\` (title and body each) so they become follow-up issues. A smaller verified change ships sooner than one large change.` };
    logger?.info?.("issue_large_split_hint", { issue: issue.number, criteria: size.criteria, packages: size.packages });
  }
  if (runItem.loopHint) issue = { ...issue, body: `${issue.body || ""}\n\n## Note from the last attempt\n\nThe previous CLI was stopped because ${runItem.loopHint}. Do not repeat that; continue from the saved work.` };
  if (autoRetryPlan) issue = { ...issue, body: `${issue.body || ""}\n\n## Instructions for this retry (the factory's plan after the last review)\n\n${autoRetryPlan}` };
  // Input guardrail: a secret pasted into the issue must not reach agent prompts, logs or transcripts.
  const leaked = scanDiffSecurity({ diff: `${issue.title || ""}\n${issue.body || ""}`.split("\n").map((l) => `+${l}`).join("\n"), changedFiles: [] }).secretFindings;
  if (leaked.length > 0) {
    const repoFullG = `${repoConfig.owner}/${repoConfig.name}`;
    await markBlocked(config, repoConfig, issue.number, state, `The issue text contains what looks like a secret (${leaked.map((f) => f.detail).join("; ").slice(0, 200)}). Remove it from the issue (and rotate it), then retry; the factory does not pass secrets to agents.`).catch(() => {});
    logger?.warn?.("issue_contains_secret", { repo: repoFullG, issue: issue.number });
    return { status: "blocked", issue: issue.number, reason: "secret_in_issue" };
  }
  if (epic) epic = { ...epic, body: sanitizeUntrustedText(epic.body) };
  // The research agent's brief (written before the first implementation) travels with the issue through every stage:
  // the implementer, the fixers and the Gate B reviewer all read the same definition of done.
  issue = withTaskBrief(issue, runItem);
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const commitMsg = `${issue.title.slice(0, 72)}\n\nCloses #${issue.number}`;
  const prTitle = `${issue.title} (#${issue.number})`;
  const log = logger.child({ repo: repoFull, issue: issue.number });
  const priorState = state.getItem(repoFull, issue.number);
  const lessonsStore = new LessonsAndEvalsStore(
    path.join(path.dirname(config.runtime.stateFile), "lessons.json")
  );
  const issueStartedAt = Date.now();
  let gateARetriesUsed = 0;
  let gateBCyclesUsed = 0;
  let gateBDefectsCaught = 0;
  let keepPipelineUntilDeploy = false;
  let keepWorktree = false;

  // Rate-limit pauses keep the worktree so the resumed run continues from the partial
  // changes (see resolveResumeStage) instead of discarding them.
  const pauseForRateLimit = async () => {
    keepWorktree = true;
    log.warn("issue_paused_rate_limit");
    updateAttempt(state, repoFull, issue.number, (a) => {
      a.rateLimitPauses += 1;
    });
    // Back in the queue (worktree and checkpoint kept), so it is picked up again once a CLI is free; without the queue
    // label nothing would claim it again (#1129 sat as "implementing" with no label and nothing running).
    await editIssueLabels(repoConfig.owner, repoConfig.name, issue.number, {
      add: [config.labels.queued],
      remove: [config.labels.inProgress],
    });
    state.upsertItem(repoFull, issue.number, { stage: "paused_rate_limit" });
    return { status: "rate_limited", issue: issue.number };
  };

  const readiness = checkIssueReadiness(issue);
  if (!readiness.ready) {
    log.warn("issue_readiness_warning", { warnings: readiness.warnings });
  }

  log.info("issue_claim", { title: issue.title, labels: issue.labels });
  state.markStage(repoFull, issue.number, "claimedAt");
  beginAttempt(state, repoFull, issue.number, {
    tier: selectModelTier(issue.labels),
    packages: extractLessonMetadata(`${issue.title || ""}\n${issue.body || ""}`).packages,
    title: issue.title,
  });
  let draftPrNumber = priorState?.draftPr && priorState?.prNumber ? priorState.prNumber : null;
  // A draft on record that is closed or merged is not a draft to publish into.
  if (draftPrNumber && ["CLOSED", "MERGED"].includes((await pullRequestState(repoConfig.owner, repoConfig.name, draftPrNumber).catch(() => null)) || "")) {
    log.warn("draft_pr_not_open_dropped", { pr: draftPrNumber });
    state.upsertItem(repoFull, issue.number, { prNumber: null, prUrl: null, draftPr: false });
    draftPrNumber = null;
  }
  // Push Gate-A-verified work as a draft PR so GitHub CI runs while Gate B reviews it. The
  // deterministic secret/supply-chain scan runs first, so nothing unscanned leaves the sandbox.
  const publishEarlyDraft = async (summary) => {
    if (process.env.FACTORY_EARLY_DRAFT_PR === "false" || !summary) return;
    const scan = scanDiffSecurity({
      diff: summary.scanDiff ?? summary.diff,
      changedFiles: summary.changedFiles,
      issueLabels: issue.labels,
    });
    if (!scan.passed) return;
    try {
      await commitAndPush(wt.worktreePath, wt.branch, commitMsg);
      if (!draftPrNumber) {
        const draft = await createPullRequest(repoConfig.owner, repoConfig.name, {
          base: repoConfig.defaultBranch,
          head: wt.branch,
          title: prTitle,
          body: `Closes #${issue.number}\n\n_Draft: Gate A passed. Independent verification (Gate B) is running while CI checks this branch._`,
          draft: true,
        });
        draftPrNumber = draft.number;
        state.upsertItem(repoFull, issue.number, { prNumber: draft.number, prUrl: draft.url, draftPr: true });
        log.info("early_draft_pr_opened", { pr: draft.number });
      }
    } catch (err) {
      log.warn("early_draft_pr_failed", { error: err instanceof Error ? err.message : String(err) });
    }
  };
  await editIssueLabels(repoConfig.owner, repoConfig.name, issue.number, {
    add: [config.labels.inProgress],
    remove: [config.labels.queued],
  });

  let wt = await createIssueWorktree({
    reposDir: config.runtime.reposDir,
    worktreesDir: config.runtime.worktreesDir,
    repoConfig,
    issueNumber: issue.number,
    title: issue.title,
  });

  if (!priorState?.claimCommentPosted) {
    const driverLabel = config.runtime.implementerDriver || "auto";
    await commentOnIssue(
      repoConfig.owner,
      repoConfig.name,
      issue.number,
      [
        "<!-- factory:claimed -->",
        "### Claimed by Sigilen Factory",
        `- **Status:** In Progress (\`${config.labels.inProgress}\`)`,
        `- **Branch:** \`${wt.branch}\``,
        `- **Driver:** \`${driverLabel}\``,
        "",
        "_Automated agent work is underway on this issue — other agents should skip it until a PR is opened or the `factory:in-progress` label is removed._",
      ].join("\n")
    ).catch(() => {});
    state.upsertItem(repoFull, issue.number, { claimCommentPosted: true });
  }

  let resumeDiffSummary = null;
  let resumeStage = "implementing";
  if (wt.resumed) {
    try {
      const candidate = await getDiffSummary(wt.worktreePath, repoConfig.defaultBranch);
      const currentHash = hashDiffSummary(candidate);
      const resolved = resolveResumeStage({
        resumed: true,
        existingItem: priorState,
        currentDiffHash: currentHash,
        changedFilesCount: candidate.changedFiles.length,
      });
      if (priorState?.interruptedAt) state.upsertItem(repoFull, issue.number, { interruptedAt: null });
      if (resolved === "gate_b_passed" || resolved === "gate_b_rework" || resolved === "gate_b" || resolved === "gate_a") {
        resumeDiffSummary = candidate;
        resumeStage = resolved;
        log.info(`checkpoint_resume_${resolved}`, {
          changedFiles: candidate.changedFiles.length,
          diffHash: currentHash.slice(0, 12),
        });
      }
    } catch {
      // Fall back to full run if diff inspection fails
    }
  }

  state.upsertItem(repoFull, issue.number, {
    title: issue.title,
    labels: issue.labels,
    body: issue.body,
    branch: wt.branch,
    worktreePath: wt.worktreePath,
    // Drop stale blocked/doom-loop text so Mission Control matches the live run.
    reason: "",
    stage:
      resumeStage === "gate_b_rework"
        ? "gate_b_rework"
        : resumeStage === "gate_b"
          ? "gate_a_passed"
          : "implementing",
  });

  const tier = selectModelTier(issue.labels);
  startIssuePipeline({
    repo: repoFull,
    issueNumber: issue.number,
    title: issue.title,
    tier,
  });

  // What the owner wrote on the issue, for every agent in the pipeline. Only the implementer used to be given the
  // issue's comments, once, when it started: a decision posted while the work was in review reached neither the
  // fixer nor the reviewer. It is added to the issue text they all receive, and read again at every step.
  try {
    const ownerNotes = ownerNotesBlock(await fetchIssueComments(repoConfig.owner, repoConfig.name, issue.number, 30), config.reviewBots || []);
    if (ownerNotes) issue = { ...issue, body: `${issue.body || ""}\n\n${ownerNotes}` };
  } catch {
    // The issue text alone is used when the comments cannot be read.
  }
  let checkpointTimer = null;
  let restoredNote = "";
  let mainConflictNote = "";
  if (process.env.FACTORY_MERGE_MAIN_ON_RESUME !== "false") {
    const sync = await mergeDefaultBranchIfBehind({ worktreePath: wt.worktreePath, defaultBranch: repoConfig.defaultBranch }).catch((err) => ({ merged: false, behind: 0, reason: String(err?.message || err).slice(0, 160) }));
    if (sync.merged || sync.reason) log.info("branch_synced_with_default", sync);
    mainConflictNote = mainConflictPromptNote(sync, repoConfig.defaultBranch || "main");
    if (sync.reason === "conflict" || state.getItem(repoFull, issue.number)?.mainConflict) {
      state.upsertItem(repoFull, issue.number, { mainConflict: sync.reason === "conflict" ? { behind: sync.behind, files: sync.conflictedFiles || [], at: new Date().toISOString() } : null });
    }
    // Also when the merge was undone: setting work aside and putting it back rewrites files as this process's user
    // (root in Docker), and the worker then cannot edit them (EACCES in Gate A codegen on #1041).
    if (sync.merged || sync.reason) await ensureWorkerOwnership(wt.worktreePath, { force: true }).catch(() => {});
  }
  try {
    // Progress is never lost: restore the checkpoint when the worktree has no local changes
    // (fresh clone, or a resumed branch tip that was reset to main) so Gate B rework does not
    // start over. Skip when the tree already has a diff — that is the live attempt.
    const emptyTree =
      !resumeDiffSummary || !(resumeDiffSummary.changedFiles || []).length;
    if (emptyTree) {
      const restored = await restoreCheckpoint({ worktreePath: wt.worktreePath, issueNumber: issue.number }).catch(() => ({ restored: false }));
      if (restored.restored) {
        // The restore runs as this process's user (root in Docker), the implementer as the worker user: without this
        // it cannot edit the restored files. The quick check looks at the top directory only, so force the walk.
        await ensureWorkerOwnership(wt.worktreePath, { force: true }).catch((err) => log.warn("checkpoint_restore_chown_failed", { error: String(err?.message || err).slice(0, 200) }));
        restoredNote = `Work from a previous attempt (${restored.files} file(s)) has been restored into this worktree as uncommitted changes. Review it with \`git status\` and \`git diff\` and continue from it; do not start over.`;
        log.info("checkpoint_restored", { files: restored.files, sha: restored.sha });
        updateIssuePipeline(repoFull, issue.number, { currentStep: `Restored ${restored.files} file(s) from the previous attempt` });
        // Re-evaluate resume stage now that the checkpoint is back on disk.
        try {
          const candidate = await getDiffSummary(wt.worktreePath, repoConfig.defaultBranch);
          const currentHash = hashDiffSummary(candidate);
          const resolved = resolveResumeStage({
            resumed: true,
            existingItem: priorState,
            currentDiffHash: currentHash,
            changedFilesCount: candidate.changedFiles.length,
          });
          if (resolved === "gate_b_passed" || resolved === "gate_b_rework" || resolved === "gate_b" || resolved === "gate_a") {
            resumeDiffSummary = candidate;
            resumeStage = resolved;
            state.upsertItem(repoFull, issue.number, {
              reason: "",
              stage:
                resolved === "gate_b_rework"
                  ? "gate_b_rework"
                  : resolved === "gate_b"
                    ? "gate_a_passed"
                    : "implementing",
            });
            log.info(`checkpoint_resume_${resolved}`, {
              changedFiles: candidate.changedFiles.length,
              diffHash: currentHash.slice(0, 12),
              afterRestore: true,
            });
          }
        } catch {
          // Keep implementing; the restored files are still on disk for the agent.
        }
      }
    }
    checkpointTimer = setInterval(() => {
      void saveCheckpoint({ worktreePath: wt.worktreePath, issueNumber: issue.number })
        .then(async (r) => {
          if (r.saved) state.upsertItem(repoFull, issue.number, { checkpointSha: r.sha, checkpointAt: new Date().toISOString(), checkpointOnGithub: Boolean(r.pushed) });
          await linkCheckpointOnIssue({ state, repoConfig, repoFull, issueNumber: issue.number, result: r, log });
        })
        .catch(() => {});
    }, Math.max(1, Number(process.env.FACTORY_CHECKPOINT_MIN) || 5) * 60_000);
    checkpointTimer.unref?.();
    let implJson = priorState?.implSummary ? { status: "completed", summary: priorState.implSummary, split_off: priorState.implSplitOff || [] } : null;
    let racedGateA = null;

    if (resumeStage === "implementing") {
      // Task brief: one read-only research run on the latest main before the first implementation (at most two tries).
      // It replaces Auto-Clarify when it succeeds, unless it found a question only the owner can answer.
      let briefBuilt = Boolean(priorState?.taskBrief?.markdown);
      let briefNeedsDecision = "";
      // Control group: a fixed share of issues (chosen by issue number, so retries stay in the same group) gets no brief,
      // which is what lets the evals say whether briefs raise the ship rate. FACTORY_TASK_BRIEF_HOLDOUT_PCT=0 turns it off.
      const briefHeldOut = taskBriefEnabled() && !briefBuilt && inBriefHoldout(repoFull, issue.number);
      if (briefHeldOut) {
        updateAttempt(state, repoFull, issue.number, (a) => {
          a.briefHoldout = true;
        });
        log.info("task_brief_holdout", {});
      }
      // Effort scales with the task: a simple (fast-tier, e.g. docs) issue that already has criteria gets no research run.
      if (taskBriefEnabled() && !briefBuilt && !briefHeldOut && (priorState?.taskBriefTries || 0) < 2 && !(tier === "fast" && readiness.ready) && takeResearchBudget(config.runtime.stateFile, "task_brief")) {
        updateIssuePipeline(repoFull, issue.number, { phase: "implementing", currentStep: "Research agent writing the task brief (criteria, files, tests, example)" });
        // The research agent reads the default branch as it is now. It used to read the base clone's own working
        // tree, which is only ever fetched, never moved: on #1350 it was 45 commits behind and the agent had to
        // work out what had landed through `git show origin/main`.
        const mainNow = await ensureMainWorktree(config, repoConfig).catch(() => null);
        const researchPath = mainNow?.path || wt.basePath;
        const briefed = await buildTaskBrief({
          config: buildResearchRuntimeConfig(config),
          repoConfig,
          issue,
          state,
          logger: log,
          basePath: researchPath,
          repoBasePath: wt.basePath,
          projectKnowledge: await getProjectKnowledge({ config, repoConfig, basePath: researchPath }).catch(() => ""),
          // Parallel sub-agents only where they pay: a large issue, and only when switched on (each one is a research run).
          // Past work on the code the issue names, and what depends on it (plain code; see src/past-work.mjs).
          context: await researchContextFor({ checkoutPath: researchPath, issue, state, repoConfig }).catch(() => ""),
          fanout: process.env.FACTORY_RESEARCH_FANOUT === "true" && size.large ? { max: Number(process.env.FACTORY_RESEARCH_FANOUT_MAX) || 3, takeBudget: () => takeResearchBudget(config.runtime.stateFile, "sub_agent") } : null,
          invoke: invokeAgent,
          extractJson: extractFinalJson,
        }).catch((err) => ({ brief: null, error: err instanceof Error ? err.message : String(err) }));
        const tries = (priorState?.taskBriefTries || 0) + 1;
        if (briefed.brief) {
          const taskBrief = { at: new Date().toISOString(), driver: briefed.driver, model: briefed.model, markdown: briefed.markdown, criteria: briefed.brief.acceptanceCriteria.length, criteriaList: briefed.brief.acceptanceCriteria, files: briefed.brief.files.length, paths: briefPaths(briefed.brief), verified: briefed.brief.verified || null };
          state.upsertItem(repoFull, issue.number, { taskBrief, taskBriefTries: tries });
          issue = withTaskBrief(issue, { taskBrief });
          briefBuilt = true;
          briefNeedsDecision = briefed.needsDecision || "";
          updateAttempt(state, repoFull, issue.number, (a) => {
            a.taskBrief = true;
          });
          await commentOnIssue(repoConfig.owner, repoConfig.name, issue.number, briefed.markdown).catch(() => {});
          log.info("task_brief_ready", { driver: briefed.driver, criteria: taskBrief.criteria, files: taskBrief.files, needsDecision: Boolean(briefNeedsDecision) });
        } else {
          state.upsertItem(repoFull, issue.number, { taskBriefTries: tries });
          log.warn("task_brief_unavailable", { error: briefed.error, tries });
        }
      }
      // Phase 1-2 Auto-Clarify: if the issue failed readiness checks, ask the Frontier Research & Plan Agent to clarify & update instructions first
      if (
        (briefBuilt ? Boolean(briefNeedsDecision) : !readiness.ready) &&
        !priorState?.autoClarified &&
        process.env.FACTORY_AUTO_CLARIFY_ISSUES !== "false"
      ) {
        updateIssuePipeline(repoFull, issue.number, {
          phase: "implementing",
          currentStep: `Research & Plan Agent clarifying unclear issue (${readiness.warnings.join(", ")})`,
        });
        const clarified = await clarifyUnclearIssue({
          config,
          repoConfig,
          issue,
          readinessWarnings: readiness.warnings,
          state,
          logger: log,
        }).catch((err) => ({
          clarified: false,
          needsApproval: false,
          error: err instanceof Error ? err.message : String(err),
        }));

        if (clarified.needsApproval) {
          await editIssueLabels(repoConfig.owner, repoConfig.name, issue.number, {
            add: [config.labels.needsApproval],
            remove: [config.labels.inProgress],
          });
          await commentOnIssue(
            repoConfig.owner,
            repoConfig.name,
            issue.number,
            `### Owner Decision Needed (Research & Plan Agent)\n\n${clarified.decisionNeeded}`
          ).catch(() => {});
          state.upsertItem(repoFull, issue.number, {
            stage: "needs_owner_approval",
            reason: clarified.decisionNeeded,
          });
          await sendFactoryAlert({
            event: "needs_owner_approval",
            repo: repoFull,
            title: `Owner decision needed on #${issue.number}: ${issue.title}`,
            detail: clarified.decisionNeeded,
            url: `https://github.com/${repoFull}/issues/${issue.number}`,
            severity: "warning",
            logger: log,
          });
          return { status: "needs_owner_approval", issue: issue.number };
        }

        if (clarified.clarified && clarified.markdown) {
          const note = `### Auto-Clarified Specification (${clarified.driver}/${clarified.model})\n\n${clarified.markdown}`;
          await commentOnIssue(repoConfig.owner, repoConfig.name, issue.number, note).catch(() => {});
          issue.body = `${issue.body || ""}\n\n${note}`;
          state.upsertItem(repoFull, issue.number, { autoClarified: true, body: issue.body });
          log.info("issue_auto_clarified", {
            driver: clarified.driver,
            model: clarified.model,
            warnings: readiness.warnings,
          });
        }
      }

      updateIssuePipeline(repoFull, issue.number, {
        phase: "implementing",
        currentStep: `Implementer (${config.runtime.implementerDriver}) writing code`,
      });
      const epicContext = epic
        ? `Epic #${epic.number}: ${epic.title || ""}\n\n${String(epic.body || "").slice(0, 2500)}`
        : "Standalone queued issue.";

      let commentsBlock = "";
      try {
        const comments = await fetchIssueComments(repoConfig.owner, repoConfig.name, issue.number, 10);
        if (comments.length > 0) {
          const formatted = comments
            // Only owners, members, collaborators (and allowlisted bots) may steer the implementer.
            .filter((c) => isTrustedAuthor({ login: c.author, association: c.authorAssociation }, config.reviewBots || []))
            .map((c) => `**@${c.author}** (${c.createdAt.slice(0, 19)}):\n${sanitizeUntrustedText(c.body).slice(0, 1500)}`)
            .join("\n\n---\n\n");
          commentsBlock = `\n\n## Recent Issue Comments & Owner Decisions\n${formatted}`;
        }
      } catch {
        // Non-fatal if comments cannot be fetched
      }

      const contextPack = await buildContextPack({
        worktreePath: wt.worktreePath,
        issueBody: issue.body || "",
        epicBody: epic?.body || "",
        issueTitle: issue.title || "",
        stateFile: config.runtime.stateFile,
        repoFull,
      }).catch(() => ({ markdown: "(Context pack unavailable.)", packages: [], files: [] }));

      // Bug triage before implementing: repro steps, suspected files, likely cause and the test to add first, posted on
      // the issue and handed to the implementer. Once per issue (FACTORY_BUG_TRIAGE=false turns it off). An issue that
      // already has a task brief is not triaged as well: the brief covers the files, the tests to write first and the
      // open questions, on the strongest model, and a second research run would only add cost.
      if (process.env.FACTORY_BUG_TRIAGE !== "false" && isBugIssue(issue) && !priorState?.bugTriaged && !String(issue.body || "").includes(BRIEF_MARKER) && !/### Factory triage/.test(issue.body || "")) {
        updateIssuePipeline(repoFull, issue.number, { phase: "implementing", currentStep: "Triaging the bug (repro steps, suspected files)" });
        const triaged = await triageBug({ config, state, logger: log, issue, contextPack: contextPack.markdown, worktreePath: wt.worktreePath, baseRepoPath: wt.basePath }).catch(() => null);
        state.upsertItem(repoFull, issue.number, { bugTriaged: true });
        if (triaged) {
          await commentOnIssue(repoConfig.owner, repoConfig.name, issue.number, triaged.markdown).catch(() => {});
          issue = { ...issue, body: `${issue.body || ""}\n\n${triaged.markdown}` };
          log.info("bug_triaged", { severity: triaged.triage.severity || null, files: (triaged.triage.suspected_files || []).length });
        }
      }

      const issueMeta = extractLessonMetadata(
        `${issue.title || ""}\n${issue.body || ""}`,
        contextPack.packages || []
      );

      // Ablation (eval:ablate): FACTORY_DISABLE_LESSONS=true leaves the learned lessons out of the prompt.
      const lessonsBlock = process.env.FACTORY_DISABLE_LESSONS === "true" ? "" : lessonsStore.formatLessonsPromptBlock(repoFull, {
        packages: issueMeta.packages,
        domains: issueMeta.domains,
      });
      updateAttempt(state, repoFull, issue.number, (a) => {
        a.lessonsInjected = (String(lessonsBlock).match(/^\s*[-*] /gm) || []).length;
      });
      updateIssuePipeline(repoFull, issue.number, {
        rulesLoaded: countRules(projectRules({ repoConfig, stateFile: config.runtime.stateFile, worktreePath: wt.worktreePath })),
        semgrepRules: semgrepRuleCount(repoConfig),
      });
      // Criteria status (Anthropic's long-running harness): the brief's criteria go into the worktree with the session
      // routine; agents flip a criterion to passing only with evidence, and Gate B reads the statuses back.
      const criteriaNow = mergeStatuses(criteriaFromBrief(state.getItem(repoFull, issue.number)?.taskBrief), state.getItem(repoFull, issue.number)?.criteriaStatus);
      const criteriaWritten = process.env.FACTORY_CRITERIA_STATUS !== "false" && (await materializeCriteria({ worktreePath: wt.worktreePath, criteria: criteriaNow, progress: state.getItem(repoFull, issue.number)?.progressNotes || "" }).catch(() => false));
      // Sprint contract (Anthropic's planner/generator/evaluator harness): a plan per criterion, approved by a skeptical
      // reviewer before any code is written; the implementer and Gate B both work from it.
      let contract = state.getItem(repoFull, issue.number)?.sprintContract || null;
      if (!contract && criteriaWritten && process.env.FACTORY_SPRINT_CONTRACT !== "false") {
        const ask = (role) => async (prompt) => {
          const r = await invokeAgent({ config, state, logger: log, role, tier: "fast", prompt, readOnly: true, worktreePath: wt.worktreePath, baseRepoPath: wt.basePath, expectJson: true });
          return r?.ok ? extractFinalJson(r.stdout) : null;
        };
        contract = await negotiateContract({ criteria: criteriaNow, issueText: `${issue.title}\n\n${issue.body || ""}`, propose: ask("implementer"), review: ask("verifier"), logger: log }).catch(() => null);
        if (contract) {
          state.upsertItem(repoFull, issue.number, { sprintContract: { ...contract, at: new Date().toISOString() } });
          log.info("sprint_contract_ready", { status: contract.status, items: contract.items.length });
        }
      }
      const criteriaBlock = criteriaWritten ? `${contract?.markdown ? `## Agreed plan (sprint contract)\nBuild to this plan; Gate B checks the change against it.\n${contract.markdown}\n\n` : ""}${criteriaPromptBlock(criteriaNow, repoConfig.smokeCommand || "")}` : "";
      const implPrompt = renderPrompt("implementer", {
        RESEARCH_OWNED: (repoConfig.researchOwnedPaths?.paths || []).join(", ") || "none configured",
        PROJECT_RULES: projectRules({ repoConfig, stateFile: config.runtime.stateFile, worktreePath: wt.worktreePath }),
        REPO_LESSONS: lessonsBlock,
        SEMGREP_RULES: semgrepRuleSummary(repoConfig, { worktreePath: wt.worktreePath, stateFile: config.runtime.stateFile }) || "(no rule checks are configured)",
        CONTEXT_PACK: criteriaBlock ? `${criteriaBlock}\n${contextPack.markdown}` : contextPack.markdown,
        EPIC_CONTEXT: epicContext,
        ISSUE_NUMBER: issue.number,
        ISSUE_TITLE: issue.title,
        ISSUE_LABELS: (issue.labels ?? []).join(", "),
        ISSUE_BODY: `${issue.body || "(no description)"}${commentsBlock}`,
      });

      const raceDrivers = selectRaceDrivers({ config, state, tier });
      let implRes;
      if (raceDrivers) {
        updateIssuePipeline(repoFull, issue.number, {
          phase: "implementing",
          activeDriver: raceDrivers.join(" vs "),
          currentStep: `Implementer race (${raceDrivers.join(" vs ")}): first to pass Gate A wins`,
        });
      }
      // null when the race cannot get a separate checkout for its second attempt: one implementer runs instead.
      const raced = raceDrivers
        ? await raceImplementers({ config, repoConfig, issue, wt, tier, prompt: [implPrompt, restoredNote, mainConflictNote].filter(Boolean).join("\n\n"), state, log, drivers: raceDrivers })
        : null;
      if (raced) {
        implRes = raced.implRes;
        racedGateA = raced.gateA;
        if (raced.wt !== wt) {
          wt = raced.wt;
          state.upsertItem(repoFull, issue.number, { branch: wt.branch, worktreePath: wt.worktreePath });
        }
      } else {
        const history = attemptHistoryNote(state.getItem(repoFull, issue.number));
        const previous = await previousWorkNote({ state, repoConfig, repoFull, issueNumber: issue.number, worktreePath: wt.worktreePath, log });
        const fullPrompt = [implPrompt, restoredNote, mainConflictNote, previous, history].filter(Boolean).join("\n\n");
        const cutOff = interruptedImplementerSession(state.getItem(repoFull, issue.number));
        if (cutOff) log.info("implementer_session_resumed", { session: cutOff.id, startedAt: cutOff.at });
        implRes = await invokeAgent({
          config: routeImplementerByEvidence({ config, state, repoFull, tier, log }),
          state,
          logger: log,
          role: "implementer",
          tier,
          // The session already holds the task and everything it read. Another CLI, or a session that is gone,
          // gets the full task instead (freshPrompt).
          prompt: cutOff ? [RESUME_AFTER_INTERRUPT, previous].filter(Boolean).join("\n\n") : fullPrompt,
          freshPrompt: fullPrompt,
          resumeSessionId: cutOff?.id || null,
          onSessionId: ({ id, driver }) => {
            if (driver === "claude") state.upsertItem(repoFull, issue.number, { implSession: { id, driver, at: new Date().toISOString() } });
          },
          expectJson: true,
          worktreePath: wt.worktreePath,
          baseRepoPath: wt.basePath,
          readOnly: false,
          onDriverStart: ({ driver, model, role }) =>
            updateIssuePipeline(repoFull, issue.number, {
              phase: "implementing",
              activeDriver: driver,
              activeModel: model || "default",
              activeRole: role,
              currentStep: `Implementer (${driver}${model ? `/${model}` : ""}) writing code`,
            }),
        });
      }
      if (implRes.driver === "claude" && implRes.sessionId) {
        // Fixers resume this session (`claude --resume`) instead of re-reading the repo cold.
        state.upsertItem(repoFull, issue.number, { claudeSessionId: implRes.sessionId });
      }
      // The run returned (finished, failed or paused): nothing is cut off any more. Only a process that died
      // mid-run leaves this set, and that is what the next attempt resumes.
      if (state.getItem(repoFull, issue.number)?.implSession) state.upsertItem(repoFull, issue.number, { implSession: null });

      if (implRes.driver) {
        state.upsertItem(repoFull, issue.number, {
          lastDriver: implRes.driver,
          lastModel: implRes.model ?? null,
        });
      }

      if (implRes.rateLimited) return await pauseForRateLimit();

      implJson = extractFinalJson(implRes.stdout);
      if (implJson?.status === "needs_owner_approval") {
        const reason = implJson.decision_needed || implJson.summary || "Agent hit an AGENTS.md hard stop.";
        log.warn("issue_needs_owner_approval", { reason });
        await editIssueLabels(repoConfig.owner, repoConfig.name, issue.number, {
          add: [config.labels.needsApproval],
          remove: [config.labels.inProgress],
        });
        await commentOnIssue(
          repoConfig.owner,
          repoConfig.name,
          issue.number,
          [
            "### Factory Escalation: Owner Approval Required",
            reason,
            "",
            "_Worktree cleaned up; factory continuing to the next eligible subtask._",
          ].join("\n")
        );
        state.upsertItem(repoFull, issue.number, { stage: "needs_owner_approval", reason });
        await sendFactoryAlert({
          event: "needs_owner_approval",
          repo: repoFull,
          title: `Owner approval required on #${issue.number}: ${issue.title}`,
          detail: reason,
          url: `https://github.com/${repoFull}/issues/${issue.number}`,
          severity: "warning",
          logger: log,
        });
        return { status: "needs_owner_approval", issue: issue.number };
      }

      if (implRes.ok && implJson?.status === "already_completed") {
        const followUps = Array.isArray(implJson.follow_ups) && implJson.follow_ups.length > 0
          ? `\n\n### Manual / External Follow-Ups\n${implJson.follow_ups.map((f) => `- ${f}`).join("\n")}`
          : "";
        await editIssueLabels(repoConfig.owner, repoConfig.name, issue.number, {
          remove: [config.labels.inProgress, config.labels.queued, config.labels.blocked],
        });
        await closeIssue(
          repoConfig.owner,
          repoConfig.name,
          issue.number,
          `### Factory Auto-Closed: Already Completed on \`main\`\n\n${implJson.summary || "All in-repository deliverables are already merged and verified on main."}${followUps}`
        );
        state.upsertItem(repoFull, issue.number, {
          stage: "completed",
          reason: implJson.summary || "Already completed on main",
        });
        log.info("issue_auto_closed_already_completed", { summary: implJson.summary || "" });
        setOutcome(state, repoFull, issue.number, "already_completed");
        return { status: "already_completed", issue: issue.number };
      }

      // Missing prerequisites: wait in the queue for them (built first) instead of blocking for a human.
      const prerequisiteIssues = (Array.isArray(implJson?.blocked_by) ? implJson.blocked_by : [])
        .map(Number)
        .filter((n) => Number.isInteger(n) && n > 0 && n !== issue.number);
      const missingPrerequisites = (Array.isArray(implJson?.prerequisites) ? implJson.prerequisites : []).filter((p) => p?.title);
      if (implRes.ok && implJson?.status === "blocked" && (prerequisiteIssues.length > 0 || missingPrerequisites.length > 0)) {
        const waitingOn = await deferForPrerequisites({
          config,
          repoConfig,
          issue,
          state,
          reason: implJson.summary || implJson.decision_needed || "",
          existing: prerequisiteIssues,
          missing: missingPrerequisites,
          epic,
          log,
        });
        if (waitingOn.length > 0) return { status: "waiting_dependency", issue: issue.number, waitingOn };
      }
      // A missing CLI, an expired login, Docker trouble or every CLI rate-limited is not the issue's fault:
      // put it back in the queue (at most 3 times) instead of blocking it.
      if (!implRes.ok && isInfraFailure(implRes)) {
        const tries = (state.getItem(repoFull, issue.number)?.infraRequeues || 0) + 1;
        if (tries <= 3) {
          await editIssueLabels(repoConfig.owner, repoConfig.name, issue.number, { add: [config.labels.queued], remove: [config.labels.inProgress] }).catch(() => {});
          state.upsertItem(repoFull, issue.number, { stage: "queued", infraRequeues: tries, reason: `Infrastructure problem (retry ${tries}/3): ${infraSummary(implRes)}` });
          log.warn("issue_requeued_infra", { tries, reason: infraSummary(implRes) });
          return { status: "requeued_infra", issue: issue.number };
        }
      }
      // A looping CLI is a factory failure, not the issue's: re-queue it for another CLI (when one is out of its pause)
      // with the loop as a hint, continuing from the saved work. Block only after loops on two different CLIs.
      if (!implRes.ok && implRes.stopDetail && /loop|repeat/i.test(implRes.stopDetail)) {
        const prior = state.getItem(repoFull, issue.number) || {};
        const loopDrivers = [...new Set([...(prior.loopDrivers || []), implRes.driver].filter(Boolean))];
        if (loopDrivers.length < 2) {
          await editIssueLabels(repoConfig.owner, repoConfig.name, issue.number, { add: [config.labels.queued], remove: [config.labels.inProgress] }).catch(() => {});
          state.upsertItem(repoFull, issue.number, { stage: "queued", loopDrivers, avoidDrivers: loopDrivers, loopHint: implRes.stopDetail, reason: `The ${implRes.driver || "implementer"} CLI looped (${implRes.stopDetail}); retrying on another CLI from the saved work.` });
          log.warn("issue_requeued_loop", { driver: implRes.driver, loopDrivers });
          return { status: "requeued_loop", issue: issue.number };
        }
      }
      // Cut off by a shutdown: leave the issue exactly as it is. It is resumed, in its session, after the restart.
      if (implRes.interrupted) throw new Error("the factory is shutting down: the implementer run was interrupted");
      if (!implRes.ok || implJson?.status === "blocked") {
        const failure = implRes.ok
          ? ""
          : implRes.stopDetail
            ? `The implementer was stopped because ${implRes.stopDetail} (last CLI: ${implRes.driver || "unknown"}), and the other CLIs could not continue the work either.`
            : `Every implementer CLI failed (last: ${implRes.driver || "unknown"}, exit ${implRes.code}${implRes.timedOut ? ", timed out" : ""}).${quoteAgentTail(
              (implRes.stderr || "").trim() || (implRes.stdout || "").trim()
            )}`;
        const detail =
          (implJson?.status === "blocked" && implJson?.summary) ||
          failure ||
          implJson?.summary ||
          `Worker "${implRes.driver || "unknown"}" exited with code ${implRes.code}${implRes.timedOut ? " (timed out)" : ""}.`;
        await markBlocked(config, repoConfig, issue.number, state, detail);
        return { status: "blocked", issue: issue.number };
      }

      // Checkpoint first, then record the stage: a crash between the two never leaves "implemented" without saved work.
      const implCkpt = await saveCheckpoint({ worktreePath: wt.worktreePath, issueNumber: issue.number }).catch(() => null);
      await linkCheckpointOnIssue({ state, repoConfig, repoFull, issueNumber: issue.number, result: implCkpt, log }).catch(() => {});
      state.upsertItem(repoFull, issue.number, {
        implCompleted: true,
        implSummary: implJson?.summary || "",
        // Kept on the record: the publish step runs later (and after any restart) and used to rebuild the
        // implementer's answer from the summary alone, so the follow-up work it split off was never filed.
        implSplitOff: normaliseSplitOff(implJson?.split_off),
        ...(implCkpt?.saved ? { checkpointSha: implCkpt.sha, checkpointAt: new Date().toISOString() } : {}),
      });
      state.markStage(repoFull, issue.number, "implementedAt");
      // Durable pipeline (phase 2): the "implement" step ends here, keeping the worktree; the next step resumes at
      // Gate A from it (resolveResumeStage sees implCompleted), so a restart never re-runs a finished implementation.
      if (stopAfter === "implemented") {
        keepWorktree = true;
        log.info("durable_step_implemented", {});
        return { status: "implemented", issue: issue.number };
      }
    }

    // Closed-loop Gate A -> Gate B verification cycles
    let gateA =
      resumeStage === "gate_b" || resumeStage === "gate_b_rework" || resumeStage === "gate_b_passed"
        ? priorState?.gateAResults || { passed: true, results: [] }
        : null;
    let gateB = null;
    let diffSummary = resumeDiffSummary;

    // Gate B budget: maxVerifyCycles, plus one extra cycle when the last rework made clear progress (fewer or less
    // serious findings). Each rework is planned first by a read-only high-tier reviewer (root cause, every instance).
    // Durable v3 runs each review and rework as its own step (startCycle > 1): carry the Gate B bookkeeping across.
    const carried = startCycle > 1 ? state.getItem(repoFull, issue.number) || {} : {};
    let extraCycleUsed = Boolean(carried.gateBExtraCycle);
    let maxCycles = Math.max(config.budgets.maxVerifyCycles + (extraCycleUsed ? 1 : 0), startCycle);
    let prevDefectScore = typeof carried.gateBLastScore === "number" ? carried.gateBLastScore : null;
    let lastReworkPlan = carried.gateBLastPlan && typeof carried.gateBLastPlan === "object" ? carried.gateBLastPlan : null;
    // Deterministic pre-checks (wiring, UI coverage) use the fix-retry budget, not Gate B cycles (#1042).
    let precheckFixes = 0;
    let loopIteration = 0;
    for (let verifyCycle = startCycle; verifyCycle <= maxCycles; verifyCycle++) {
      // Cached Gate A / Gate B results apply only to the first pass of this run: after any fix (including a pre-check fix
      // that keeps the cycle number) the changed code is checked again.
      const firstIteration = loopIteration++ === 0;
      // Skip Gate A on cycle 1 if resuming from a verified identical diff hash
      const reuseCachedGateA =
        firstIteration && (resumeStage === "gate_b" || resumeStage === "gate_b_rework" || resumeStage === "gate_b_passed");
      const reuseCachedGateB =
        firstIteration &&
        resumeStage === "gate_b_rework" &&
        Boolean(priorState?.gateBVerdict && typeof priorState.gateBVerdict === "object");
      // A Gate B pass is sealed to the exact content it reviewed: the publish step reuses it instead of reviewing again.
      const reuseCachedGatePass =
        firstIteration &&
        resumeStage === "gate_b_passed" &&
        Boolean(priorState?.gateBPassedVerdict && typeof priorState.gateBPassedVerdict === "object");
      let gateAPassed = reuseCachedGateA;
      let retryCheck = null;

      const mechanicalTried = new Set();
      for (let fixAttempt = 0; !reuseCachedGateA && fixAttempt <= config.budgets.maxFixRetries; fixAttempt++) {
        diffSummary = await getDiffSummary(wt.worktreePath, repoConfig.defaultBranch);
        const gateAArgs = {
          config,
          repoConfig,
          issue,
          enforceSize: true,
          worktreePath: wt.worktreePath,
          baseRepoPath: wt.basePath,
          changedFiles: diffSummary.changedFiles,
          logger: log,
          cycle: verifyCycle,
        };
        if (racedGateA) {
          // The winning race attempt already passed Gate A on this exact tree.
          gateA = racedGateA;
          racedGateA = null;
        } else if (fixAttempt > 0 && retryCheck) {
          // Re-run the checks the fixer worked on first (fail fast); only when they pass,
          // run the remaining checks once on the same tree.
          const again = Array.isArray(retryCheck) ? retryCheck : [retryCheck];
          gateA = await runGateA({ ...gateAArgs, onlyChecks: again });
          if (gateA.passed) {
            const rest = await runGateA({ ...gateAArgs, skipChecks: again });
            gateA = { passed: rest.passed, results: [...gateA.results, ...rest.results] };
          }
        } else {
          gateA = await runGateA(gateAArgs);
        }

        if (gateA.passed) {
          gateAPassed = true;
          // Gate A can change the tree itself (it puts protected and forbidden files back to the default branch,
          // and applies formatter fixes): the review and the security scan must read the tree as it is now.
          diffSummary = await getDiffSummary(wt.worktreePath, repoConfig.defaultBranch).catch(() => diffSummary);
          break;
        }

        if (fixAttempt === config.budgets.maxFixRetries) break;

        const failedSteps = gateA.results.filter((r) => !r.passed);
        const failedStep = failedSteps[0];
        const configured = failedSteps.map((s) => s.name).filter((n) => (repoConfig.gateACommands ?? []).some((c) => c.name === n));
        retryCheck = configured.length === failedSteps.length && configured.length > 0 ? (configured.length === 1 ? configured[0] : configured) : null;
        const failedNames = failedSteps.map((s) => s.name).join(", ");
        // Not this change's failure: every error is in a package the change does not edit and cannot affect (the
        // default branch is broken there, or the environment drifted). No fixer runs and the issue is not blocked: one
        // top-priority issue asks for the default branch to be fixed, and this issue waits for it and resumes by itself.
        if (retryCheck && failedSteps.length === 1 && process.env.FACTORY_GATE_A_REACH !== "false") {
          const verdict = failureBeyondReach({ output: failedStep.output, changedFiles: diffSummary.changedFiles, checkoutPath: wt.worktreePath });
          if (verdict.foreign) {
            log.warn("gate_a_failure_beyond_reach", { check: failedStep.name, packages: verdict.packages, files: verdict.files.slice(0, 5) });
            const fixIssue = await ensureMainBrokenIssue({ config, repoConfig, check: failedStep.name, verdict, output: failedStep.output, foundOn: issue.number }).catch(() => null);
            if (fixIssue) {
              await saveCheckpoint({ worktreePath: wt.worktreePath, issueNumber: issue.number }).catch(() => null);
              const waitingOn = await deferForPrerequisites({ config, repoConfig, issue, state, reason: `Gate A's ${failedStep.name} fails in ${verdict.packages.join(", ")}, which this change does not touch and cannot affect (${verdict.why}). The work done so far is saved and continues once #${fixIssue} lands.`, existing: [fixIssue], epic, log });
              if (waitingOn.length > 0) return { status: "waiting_dependency", issue: issue.number, waitingOn };
            }
          }
        }
        gateARetriesUsed += 1;
        // Mechanical fixes first: formatting or lint autofix by the repo's own command, no agent; then Gate A again.
        const mech = await runMechanicalFix({ config, repoConfig, failedStep, worktreePath: wt.worktreePath, baseRepoPath: wt.basePath, changedFiles: diffSummary.changedFiles, tried: mechanicalTried });
        if (mech.applied) {
          log.info("gate_a_mechanical_fix", { check: failedStep?.name, command: String(mech.command).slice(0, 200) });
          continue;
        }
        if (failedStep?.name) {
          lessonsStore.addLesson(repoFull, {
            source: `gate_a:${failedStep.name}`,
            rule: `Ensure ${failedStep.name} passes before finishing (${String(failedStep.output || "").split("\n").find((l) => /error|fail/i.test(l)) || "check failed"})`,
            issueNumber: issue.number,
          });
        }
        log.warn("gate_a_retry_fixer", {
          attempt: fixAttempt + 1,
          failedCheck: failedNames || failedStep?.name,
          failedChecks: failedSteps.length,
        });

        updateIssuePipeline(repoFull, issue.number, {
          phase: "gate_a",
          currentStep: `Gate A failed (${failedStep?.name || "check"}) — fixer retry ${fixAttempt}`,
        });

        const priorAttempts = Array.isArray(state.getItem(repoFull, issue.number)?.priorFixAttempts)
          ? [...state.getItem(repoFull, issue.number).priorFixAttempts]
          : [];
        const fixPrompt = renderPrompt("fixer", {
          PROJECT_RULES: projectRules({ repoConfig, stateFile: config.runtime.stateFile, worktreePath: wt.worktreePath }),
          ISSUE_NUMBER: issue.number,
          ISSUE_TITLE: issue.title,
          FAILURE_STAGE: `Gate A (${failedNames || "checks"})`,
          FAILURE_DETAILS: gateAFailureDetails(failedSteps, (s) => [failureContext(s.output || ""), remediationSection(repoConfig, s)].filter(Boolean).join("\n\n")),
          PREVIOUS_ATTEMPTS:
            priorAttempts.length > 0 ? priorAttempts.join("\n") : "(none — first attempt)",
          ISSUE_BODY: [issue.body || "", mainConflictNote].filter(Boolean).join("\n\n"),
        });

        const fixRes = await invokeAgent({
          config,
          state,
          logger: log,
          role: "fixer",
          tier: fixerTierFor(failedSteps.length > 1 ? failedSteps : failedStep, tier),
          prompt: fixPrompt,
          resumeSessionId: state.getItem(repoFull, issue.number)?.claudeSessionId || null,
          worktreePath: wt.worktreePath,
          baseRepoPath: wt.basePath,
          readOnly: false,
          onDriverStart: ({ driver, model, role }) =>
            updateIssuePipeline(repoFull, issue.number, {
              phase: "gate_a",
              activeDriver: driver,
              activeModel: model || "default",
              activeRole: role,
              currentStep: `Gate A fixer (${driver}${model ? `/${model}` : ""}) retrying ${failedStep?.name || "check"}`,
            }),
        });

        if (fixRes.rateLimited) return await pauseForRateLimit();

        const parsedFix = extractFinalJson(fixRes.stdout || "");
        const fixSummary = String(
          parsedFix?.summary || (fixRes.stdout || "").trim().slice(-240) || "Attempted fix"
        )
          .replace(/\s+/g, " ")
          .slice(0, 260);
        priorAttempts.push(
          `- [Gate A ${failedStep?.name || "check"} · attempt ${fixAttempt + 1} (${fixRes.driver || "fixer"})]: ${fixSummary}`
        );
        state.upsertItem(repoFull, issue.number, {
          priorFixAttempts: priorAttempts.slice(-5),
        });
      }

      if (!gateAPassed) {
        const failedStep = gateA?.results.find((r) => !r.passed);
        await markBlocked(
          config,
          repoConfig,
          issue.number,
          state,
          `Gate A failed (${failedStep?.name}) after ${config.budgets.maxFixRetries} fix retries:\n\`\`\`\n${(failedStep?.output || "").slice(-1500)}\n\`\`\``
        );
        return { status: "blocked", issue: issue.number };
      }

      if (reuseCachedGatePass) {
        gateBCyclesUsed = verifyCycle;
        gateB = { passed: true, malformed: false, rateLimited: false, verdict: priorState.gateBPassedVerdict, driver: priorState.gateBPassedDriver || config.runtime.verifierDriver, model: priorState.gateBPassedModel || null };
        log.info("checkpoint_reuse_gate_b_pass", { cycle: verifyCycle });
        break;
      }
      if (reuseCachedGateB) {
        gateBCyclesUsed = verifyCycle;
        gateB = {
          passed: false,
          malformed: false,
          rateLimited: false,
          verdict: priorState.gateBVerdict,
          driver: priorState.gateBDriver || config.runtime.verifierDriver,
          model: priorState.gateBModel || null,
        };
        log.info("checkpoint_reuse_gate_b_verdict", {
          cycle: verifyCycle,
          defects: gateB.verdict?.defects?.length ?? 0,
        });
      } else {
        // Checkpoint first, then record Gate A as passed: the evidence never points at work that was not saved.
        const gateACkpt = await saveCheckpoint({ worktreePath: wt.worktreePath, issueNumber: issue.number }).catch(() => null);
        // Grade the research agent's brief against what was actually built (plain code): did it name the right files?
        const briefNamed = state.getItem(repoFull, issue.number)?.taskBrief?.paths;
        const briefScore = Array.isArray(briefNamed) ? scoreBrief(briefNamed, diffSummary.changedFiles) : null;
        if (briefScore) {
          updateAttempt(state, repoFull, issue.number, (a) => {
            a.briefScore = briefScore;
          });
          log.info("task_brief_scored", briefScore);
        }
        state.upsertItem(repoFull, issue.number, {
          ...(gateACkpt?.saved ? { checkpointSha: gateACkpt.sha, checkpointAt: new Date().toISOString() } : {}),
          stage: "gate_a_passed",
          // Drop the prior blocked/fixer reason so Mission Control does not keep
          // showing "Gate A failed …" after a successful pass (resume/checkpoint).
          reason: "",
          fixRetries: 0,
          changedFiles: diffSummary.changedFiles,
          linesChanged: diffSummary.linesChanged,
          gateADiffHash: hashDiffSummary(diffSummary),
          gateAResults: {
            passed: true,
            results: (gateA?.results ?? []).map((r) => ({
              name: r.name,
              passed: r.passed,
              durationMs: r.durationMs,
            })),
          },
        });

        state.markStage(repoFull, issue.number, "gateAPassedAt");
        await publishEarlyDraft(diffSummary);
        // Durable pipeline (phase 3): the "Gate A" step ends once Gate A first passes (worktree kept, draft PR open);
        // the next step resumes at Gate B (resolveResumeStage matches gateADiffHash), so Gate A is never re-run.
        if (stopAfter === "gate_a_passed" && firstIteration) {
          keepWorktree = true;
          log.info("durable_step_gate_a_passed", {});
          return { status: "gate_a_passed", issue: issue.number };
        }
        // Durable v3 "rework" step: ends once the fixed change passes Gate A again (the next step reviews it).
        if (stopAfter === "rework_done" && !firstIteration) {
          keepWorktree = true;
          log.info("durable_step_rework_done", { cycle: verifyCycle });
          return { status: "gate_a_passed", issue: issue.number, cycle: verifyCycle };
        }

        // Gate B: Independent read-only Verifier
        updateIssuePipeline(repoFull, issue.number, {
          phase: "gate_b",
          currentStep: `Gate B (${config.runtime.verifierDriver}) verifying diff — cycle ${verifyCycle}`,
        });
        gateBCyclesUsed = verifyCycle;
        // A resumed issue can arrive here without Gate A having run in this process: protected guide edits are put
        // back now too, or the Security Gate inside the review blocks a change whose code is correct.
        if ((await revertProtectedGuides({ worktreePath: wt.worktreePath, repoConfig, issue, changedFiles: diffSummary?.changedFiles || [], logger: log }).catch(() => [])).length > 0) {
          diffSummary = await getDiffSummary(wt.worktreePath, repoConfig.defaultBranch).catch(() => diffSummary);
        }
        gateB = await runGateB({
          config,
          repoConfig,
          state,
          logger: log,
          issue,
          gateA,
          diffSummary,
          worktreePath: wt.worktreePath,
          baseRepoPath: wt.basePath,
          implementerDriver: state.getItem(repoFull, issue.number)?.lastDriver || config.runtime.implementerDriver,
          previousReview: verifyCycle > 1 ? state.getItem(repoFull, issue.number)?.gateBVerdict || null : null,
        });

        // By rule, not by prompt: a finding about a file this issue may not change cannot block it.
        // (runGateB has already taken them out of the verdict; here they are kept on the record and on the issue.)
        {
          const filtered = { followUps: Array.isArray(gateB.verdict?.followUpFindings) ? gateB.verdict.followUpFindings : [] };
          if (filtered.followUps.length > 0) {
            const prior = state.getItem(repoFull, issue.number)?.reviewFollowUps || [];
            const lines = filtered.followUps.map((f) => `${f.file}: ${String(f.issue || "").replace(/\s+/g, " ").slice(0, 300)}`);
            state.upsertItem(repoFull, issue.number, { reviewFollowUps: [...new Set([...prior, ...lines])].slice(-12) });
            await commentOnIssue(
              repoConfig.owner,
              repoConfig.name,
              issue.number,
              `### Follow-ups from the review (not part of this change)\n\nThe reviewer asked for changes to files this issue may not edit. They do not block it; someone who may edit those files should make them:\n\n${lines.map((l) => `- ${l}`).join("\n")}`
            ).catch(() => {});
          }
        }
        if (gateB.rateLimited) return await pauseForRateLimit();
        updateAttempt(state, repoFull, issue.number, (a) => {
          a.verdicts.push({ passed: Boolean(gateB.passed), defects: gateB.verdict?.defects?.length ?? 0, driver: gateB.driver || null });
          // How the brief's definition of done held up at the first independent review (recorded once per attempt).
          if (a.taskBrief && !a.briefReview) {
            const review = briefReviewStats(gateB.verdict);
            if (review) a.briefReview = review;
          }
        });

        if (gateB.passed) {
          state.markStage(repoFull, issue.number, "gateBPassedAt");
          state.upsertItem(repoFull, issue.number, {
            gateBVerdict: null,
            gateBDiffHash: null,
            gateBDriver: null,
            gateBModel: null,
            // Sealed pass: valid only for this exact content (content hash), reused by the publish step.
            gateBPassedHash: hashDiffSummary(diffSummary),
            gateBPassedVerdict: gateB.verdict,
            gateBPassedDriver: gateB.driver || null,
            gateBPassedModel: gateB.model || null,
          });
          if (stopAfter === "gate_b_reviewed") {
            keepWorktree = true;
            log.info("durable_step_reviewed", { cycle: verifyCycle, passed: true });
            return { status: "gate_b_passed", issue: issue.number, cycle: verifyCycle };
          }
          updateIssuePipeline(repoFull, issue.number, {
            reworkNote: null,
            gateBSummary: null,
            gateBDefects: [],
          });
          break;
        }
      }

      // Never blame valid code or re-run Gate A when every verifier returned malformed JSON
      if (gateB.malformed) {
        await markBlocked(
          config,
          repoConfig,
          issue.number,
          state,
          `Gate B verifier returned malformed output after failover (${gateB.driver || "verifier"} / ${gateB.model || "default"}):\n\n${formatVerifierMarkdown(gateB.verdict, gateB.driver, gateB.model)}`
        );
        return { status: "blocked", issue: issue.number };
      }

      const deterministicPrecheck = ["wiring-check", "ui-coverage", "tests-first"].includes(gateB.driver);
      if (deterministicPrecheck && precheckFixes < (config.budgets.maxFixRetries || 3)) {
        precheckFixes += 1;
        verifyCycle -= 1;
        log.info("gate_b_precheck_fix", { check: gateB.driver, attempt: precheckFixes });
      }
      const defectScore = verdictDefectScore(gateB.verdict);
      if (verifyCycle === maxCycles && !extraCycleUsed && prevDefectScore !== null && defectScore < prevDefectScore) {
        maxCycles += 1;
        extraCycleUsed = true;
        log.info("gate_b_extra_cycle_for_progress", { cycle: verifyCycle, before: prevDefectScore, now: defectScore });
      }
      prevDefectScore = defectScore;
      state.upsertItem(repoFull, issue.number, { gateBLastScore: defectScore, gateBExtraCycle: extraCycleUsed });
      if (verifyCycle === maxCycles) {
        // One automatic retry when the findings need no decision from the owner: the factory's own plan becomes the
        // retry instructions (posted on the issue), so only genuine decisions reach "Needs you".
        const priorItem = state.getItem(repoFull, issue.number) || {};
        if (lastReworkPlan && lastReworkPlan.needsOwnerDecision === false && !priorItem.autoRetried) {
          const planText = formatReworkPlan(lastReworkPlan);
          state.upsertItem(repoFull, issue.number, { autoRetried: true, retryPlan: planText, stage: "approved", failures: [], fixRejections: [], reason: "" });
          await commentOnIssue(repoConfig.owner, repoConfig.name, issue.number, `### Automatic retry\n\nThe independent verifier rejected the change after ${verifyCycle} cycles, and its findings need no decision from you, so the factory retries once with this plan:\n\n${planText}`).catch(() => {});
          await editIssueLabels(repoConfig.owner, repoConfig.name, issue.number, { add: [config.labels.queued], remove: [config.labels.inProgress, config.labels.blocked] }).catch(() => {});
          log.info("gate_b_auto_retry_with_plan", { cycle: verifyCycle });
          return { status: "requeued", issue: issue.number, reason: "auto_retry_with_plan" };
        }
        await markBlocked(
          config,
          repoConfig,
          issue.number,
          state,
          `Independent Verifier rejected after ${verifyCycle} cycles:\n\n${formatVerifierMarkdown(gateB.verdict, gateB.driver, gateB.model)}${lastReworkPlan?.needsOwnerDecision && lastReworkPlan.ownerQuestion ? `\n\n**Decision needed:** ${lastReworkPlan.ownerQuestion}` : ""}`
        );
        return { status: "blocked", issue: issue.number };
      }

      const defectHighlights = (gateB.verdict?.defects ?? []).slice(0, 5).map((d) => ({
        severity: String(d?.severity || "major"),
        file: String(d?.file || ""),
        issue: String(d?.issue || "").slice(0, 180),
      }));
      gateBDefectsCaught += defectHighlights.length;
      if (!reuseCachedGateB) {
        for (const d of defectHighlights.slice(0, 2)) {
          if (["blocker", "major"].includes(d.severity.toLowerCase()) && d.issue) {
            lessonsStore.addLesson(repoFull, {
              source: "gate_b",
              rule: d.file ? `${d.file}: ${d.issue}` : d.issue,
              issueNumber: issue.number,
            });
          }
        }
        state.upsertItem(repoFull, issue.number, {
          stage: "gate_b_rework",
          gateBDiffHash: hashDiffSummary(diffSummary),
          gateBVerdict: gateB.verdict,
          gateBDriver: gateB.driver || null,
          gateBModel: gateB.model || null,
        });
      }
      // Durable v3 "review" step: ends once the verdict is recorded; the "rework" step resumes from it.
      if (stopAfter === "gate_b_reviewed") {
        keepWorktree = true;
        log.info("durable_step_reviewed", { cycle: verifyCycle, passed: false });
        return { status: "gate_b_rework", issue: issue.number, cycle: verifyCycle };
      }

      log.warn("gate_b_rejected_rework", {
        cycle: verifyCycle,
        defects: gateB.verdict?.defects?.length ?? 0,
        summary: gateB.verdict?.summary?.slice(0, 200) || "",
      });
      updateIssuePipeline(repoFull, issue.number, {
        phase: "gate_b",
        currentStep: `Gate B fixing ${gateB.verdict?.defects?.length ?? 0} defect(s) — then re-verify Gate A`,
        reworkNote: `Gate B flagged ${gateB.verdict?.defects?.length ?? 0} defect(s) (cycle ${verifyCycle}) — fixer repairing, then re-verifying Gate A`,
        gateBSummary: (gateB.verdict?.summary || "").slice(0, 260),
        gateBDefects: defectHighlights,
      });

      const priorReworkAttempts = Array.isArray(state.getItem(repoFull, issue.number)?.priorFixAttempts)
        ? [...state.getItem(repoFull, issue.number).priorFixAttempts]
        : [];
      const reworkVerdict = { ...gateB.verdict, defects: [...(gateB.verdict?.defects || []), ...threatModelConsistencyDefects(wt.worktreePath, gateB.verdict)] };
      const reworkRules = projectRules({ repoConfig, stateFile: config.runtime.stateFile, worktreePath: wt.worktreePath });
      // The planner is a cold, top-tier run that re-reads the code before every fix. The reviewer's verdict already
      // names the defects, so the first rework goes straight to the fixer; the planner is kept for a change the
      // reviewer has rejected before (FACTORY_REWORK_PLANNER=always | never | auto).
      const plannerMode = process.env.FACTORY_REWORK_PLANNER || "auto";
      const planFirst = plannerMode === "always" || (plannerMode !== "never" && verifyCycle > 1);
      const planRes = !planFirst || ["wiring-check", "ui-coverage", "tests-first"].includes(gateB.driver) ? null : await invokeAgent({
        config,
        state,
        logger: log,
        role: "verifier",
        tier: "high",
        prompt: renderPrompt("rework-planner", { ISSUE_NUMBER: issue.number, ISSUE_TITLE: issue.title, FAILURE_DETAILS: JSON.stringify(reworkVerdict, null, 2), PROJECT_RULES: reworkRules, ISSUE_BODY: issue.body || "" }),
        worktreePath: wt.worktreePath,
        baseRepoPath: wt.basePath,
        readOnly: true,
      }).catch(() => null);
      lastReworkPlan = planRes?.ok ? extractFinalJson(planRes.stdout) : null;
      state.upsertItem(repoFull, issue.number, { gateBLastPlan: lastReworkPlan });
      if (lastReworkPlan) log.info("gate_b_rework_planned", { instances: (lastReworkPlan.instances || []).length, needsOwnerDecision: Boolean(lastReworkPlan.needsOwnerDecision) });
      const reworkPrompt = renderPrompt("fixer", {
        PROJECT_RULES: reworkRules,
        ISSUE_NUMBER: issue.number,
        ISSUE_TITLE: issue.title,
        FAILURE_STAGE: "Gate B (Independent Verifier)",
        FAILURE_DETAILS: `${JSON.stringify(reworkVerdict, null, 2)}\n\nFix the cause, not only the cited line: for each defect, search the change for every other place with the same problem and fix those too. Add or correct the tests the reviewer asked for. Every defect listed above is fixed in this pass: none may be left as a follow-up, because the next review fails the change for any that is still there. If you are sure a finding is wrong, do not skip it silently: say which one and show the code that proves it in your summary.${lastReworkPlan ? `\n\n## Fix plan (from a read-only review of the code: follow it and fix every instance, not only the cited line)\n\n${formatReworkPlan(lastReworkPlan)}` : ""}`,
        PREVIOUS_ATTEMPTS:
          priorReworkAttempts.length > 0 ? priorReworkAttempts.join("\n") : "(none — first attempt)",
        ISSUE_BODY: [issue.body || "", mainConflictNote].filter(Boolean).join("\n\n"),
      });

      const reworkRes = await invokeAgent({
        config,
        state,
        logger: log,
        role: "fixer",
        // The rework is judged by a high-tier verifier: fix it with the high tier too.
        tier: "high",
        prompt: reworkPrompt,
        resumeSessionId: state.getItem(repoFull, issue.number)?.claudeSessionId || null,
        worktreePath: wt.worktreePath,
        baseRepoPath: wt.basePath,
        readOnly: false,
        onDriverStart: ({ driver, model, role }) =>
          updateIssuePipeline(repoFull, issue.number, {
            phase: "gate_b",
            activeDriver: driver,
            activeModel: model || "default",
            activeRole: role,
            currentStep: `Gate B fixer (${driver}${model ? `/${model}` : ""}) reworking`,
          }),
      });

      if (reworkRes.rateLimited) return await pauseForRateLimit();

      const parsedRework = extractFinalJson(reworkRes.stdout || "");
      const reworkSummary = String(
        parsedRework?.summary || (reworkRes.stdout || "").trim().slice(-240) || "Attempted rework"
      )
        .replace(/\s+/g, " ")
        .slice(0, 260);
      priorReworkAttempts.push(
        `- [Gate B rework · cycle ${verifyCycle} (${reworkRes.driver || "fixer"})]: ${reworkSummary}`
      );
      state.upsertItem(repoFull, issue.number, {
        priorFixAttempts: priorReworkAttempts.slice(-5),
      });
    }

    // Both Gate A and Gate B passed -> commit, push, open PR!
    updateIssuePipeline(repoFull, issue.number, {
      phase: "creating_pr",
      currentStep: "Committing branch, pushing & opening PR",
    });
    await commitAndPush(wt.worktreePath, wt.branch, commitMsg);

    const prBody = [
      `Closes #${issue.number}`,
      epic ? `Parent Epic: #${epic.number}` : "",
      "",
      "### Summary",
      implJson?.summary || "Implemented per issue specification.",
      "",
      formatEvidence(gateA, gateB),
      "",
      "### Gate A: Deterministic Local Verification",
      formatGateASummary(gateA),
      "",
      formatVerifierMarkdown(gateB.verdict, gateB.driver, gateB.model),
      (gateB.verdict?.deferred?.length ?? 0) > 0
        ? `\n### After deploy\nThese need a live system, so they are checked after this change deploys (the factory opens a post-deploy issue):\n${gateB.verdict.deferred.map((d) => `- [ ] ${d.criterion}`).join("\n")}`
        : null,
    ]
      .filter((l) => l !== null && l !== undefined)
      .join("\n");

    let pr;
    if (draftPrNumber) {
      // The draft has been running CI during Gate B: publish the final body and mark it ready.
      await editPullRequestBody(repoConfig.owner, repoConfig.name, draftPrNumber, prBody);
      await markPullRequestReady(repoConfig.owner, repoConfig.name, draftPrNumber);
      pr = { number: draftPrNumber, url: state.getItem(repoFull, issue.number)?.prUrl || "" };
    } else {
      pr = await createPullRequest(repoConfig.owner, repoConfig.name, {
        base: repoConfig.defaultBranch,
        head: wt.branch,
        title: prTitle,
        body: prBody,
      });
    }

    await postBugbotStatus({
      repoConfig,
      worktreePath: wt.worktreePath,
      stateFile: config.runtime.stateFile,
      setStatus: setCommitStatus,
      runGit: (args) => runCmdOrThrow("git", args, { timeoutMs: 15_000 }),
    });
    state.markStage(repoFull, issue.number, "prReadyAt");
    state.upsertItem(repoFull, issue.number, {
      stage: "pr_open",
      deferredChecks: gateB.verdict?.deferred || [],
      draftPr: false,
      prNumber: pr.number,
      prUrl: pr.url,
      verifierPassed: true,
      reason: "",
      shepherdRetries: 0,
      changedFiles: diffSummary.changedFiles,
      linesChanged: diffSummary.linesChanged,
    });

    // Work the implementer split off to keep this PR small becomes new issues linked to this one.
    const splitOff = state.getItem(repoFull, issue.number)?.splitOffCreated ? [] : normaliseSplitOff(implJson?.split_off?.length ? implJson.split_off : state.getItem(repoFull, issue.number)?.implSplitOff);
    // Marked before creating: a crash in the middle then files nothing twice (createIssue also de-duplicates titles).
    if (splitOff.length) state.upsertItem(repoFull, issue.number, { splitOffCreated: true });
    for (const part of splitOff) {
      if (!part?.title) continue;
      const labels = (issue.labels || []).filter((l) => !String(l).startsWith("factory:") && l !== config.labels.needsApproval);
      await createIssue(repoConfig.owner, repoConfig.name, {
        title: String(part.title).slice(0, 200),
        body: `${String(part.body || "").trim()}\n\nSplit off from #${issue.number} (PR #${pr.number}) to keep that PR small.`,
        labels: [...new Set([...labels, config.labels.queued])],
      })
        .then((created) => log.info("split_off_issue_created", { issue: created.number, from: issue.number }))
        .catch((err) => log.warn("split_off_issue_failed", { error: err instanceof Error ? err.message : String(err) }));
    }
    setOutcome(state, repoFull, issue.number, "pr_open", {
      prNumber: pr.number,
      gateARetries: gateARetriesUsed,
      gateBCycles: gateBCyclesUsed,
      gateBDefects: gateBDefectsCaught,
      durationMs: Date.now() - issueStartedAt,
      changedFiles: (diffSummary?.changedFiles || []).slice(0, 200),
    });

    log.info("pr_created", { pr: pr.number, url: pr.url });
    void deleteCheckpoint({ basePath: wt.basePath, issueNumber: issue.number });
    updateIssuePipeline(repoFull, issue.number, {
      phase: "awaiting_deploy",
      currentStep: `PR #${pr.number} opened — tracking until deploy`,
    });
    keepPipelineUntilDeploy = true;
    return { status: "pr_open", issue: issue.number, prNumber: pr.number, prUrl: pr.url };
  } finally {
    if (checkpointTimer) clearInterval(checkpointTimer);
    // No PR (blocked, failed, waiting, aborted): keep the work as a checkpoint before the worktree goes.
    if (!keepPipelineUntilDeploy && !keepWorktree) {
      await saveCheckpoint({ worktreePath: wt.worktreePath, issueNumber: issue.number })
        .then((r) => r.saved && state.upsertItem(repoFull, issue.number, { checkpointSha: r.sha, checkpointAt: new Date().toISOString() }))
        .catch(() => {});
    }
    if (!keepPipelineUntilDeploy) finishIssuePipeline(repoFull, issue.number);
    if (keepWorktree) releaseIssueWorktree(wt.worktreePath);
    else await removeIssueWorktree(wt.basePath, wt.worktreePath);
  }
}

/** Stages where an issue's PR is still open or its merge is not yet deployed. */
export const OPEN_PR_STAGES = new Set(["pr_open", "ready_for_review", "merge_queued", "merged", "monitoring_deploy"]);

export function openPrWorkItems(state, repoFull) {
  // A blocked issue whose PR is still open is still open work: it waits for a human, and new
  // issues should not pile up behind it.
  return (state?.listItems?.() || []).filter(
    (it) =>
      it.repo === repoFull &&
      (OPEN_PR_STAGES.has(it.stage) || (it.stage === "blocked" && it.prNumber && !it.mergedAt && !it.closedAt))
  );
}

/**
 * How many issues may have an open or undeployed PR before new work waits. FACTORY_MAX_OPEN_PRS
 * (0 = no limit); FACTORY_WAIT_FOR_PR_DEPLOY=true means 1; otherwise the configured concurrency.
 */
export function resolveWipLimit(concurrency) {
  const raw = process.env.FACTORY_MAX_OPEN_PRS;
  if (raw !== undefined && String(raw).trim() !== "") return Math.max(0, Math.floor(Number(raw)) || 0);
  if (process.env.FACTORY_WAIT_FOR_PR_DEPLOY === "true") return 1;
  return Math.max(3, Number(concurrency) || 1);
}

/**
 * Reorder the implementer chain by this repo's eval history (good outcomes, Wilson lower bound),
 * so the CLI that actually ships for this tier goes first. FACTORY_EVAL_ROUTING=false disables.
 */
export function routeImplementerByEvidence({ config, state, repoFull, tier, log = null }) {
  if (process.env.FACTORY_EVAL_ROUTING === "false" || !state?.db) return config;
  const configured = [config.runtime.implementerDriver, ...String(config.runtime.implementerFailover || "").split(",").map((d) => d.trim())].filter(
    (d, i, arr) => d && arr.indexOf(d) === i
  );
  const order = rankDriversByEvidence(listAttempts(state, { repo: repoFull, limit: 500 }), { candidates: configured, tier });
  if (order[0] === configured[0]) return config;
  log?.info("eval_routing_applied", { tier, order });
  return { ...config, runtime: { ...config.runtime, implementerDriver: order[0], implementerFailover: order.slice(1).join(",") } };
}

/**
 * Drivers for a best-of-2 implementer race, or null when racing does not apply. Races run for
 * the tiers in FACTORY_RACE_TIERS (default: high, i.e. P0/P1/security) when two distinct healthy
 * providers are available.
 */
export function selectRaceDrivers({ config, state, tier }) {
  const tiers = String(process.env.FACTORY_RACE_TIERS ?? "high")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!tiers.includes(tier)) return null;
  const { healthyPool } = selectDistributedDrivers({ config, state, count: 1, role: "implementer" });
  const primary = config.runtime.implementerDriver;
  const alt = healthyPool.find((d) => d !== primary);
  return alt && healthyPool.includes(primary) ? [primary, alt] : null;
}

/**
 * Two implementers on different providers work the same issue in separate worktrees; the first
 * whose work passes Gate A wins and the other is aborted. Wall-clock time is the faster attempt.
 */
async function raceImplementers({ config, repoConfig, issue, wt, tier, prompt, state, log, drivers }) {
  // The second attempt needs its own checkout. When its branch is already checked out by the first (an earlier race
  // that "-alt" won), adding it fails, and sharing the folder would let the loser's clean-up delete the winner's work
  // (#1143). Then there is no race: the caller runs one implementer.
  let altWt = null;
  try {
    altWt = await createIssueWorktree({
      reposDir: config.runtime.reposDir,
      worktreesDir: config.runtime.worktreesDir,
      repoConfig,
      issueNumber: issue.number,
      title: issue.title,
      variant: "alt",
    });
  } catch (err) {
    log.warn("implementer_race_skipped", { reason: err instanceof Error ? err.message.slice(0, 300) : String(err) });
    return null;
  }
  if (path.resolve(altWt.worktreePath) === path.resolve(wt.worktreePath)) {
    log.warn("implementer_race_skipped", { reason: "both attempts would share one checkout", worktreePath: wt.worktreePath });
    return null;
  }
  const worktrees = [wt, altWt];
  const attempt = (attemptWt, driver) => async (signal) => {
    const attemptConfig = { ...config, runtime: { ...config.runtime, implementerDriver: driver, implementerFailover: "" } };
    const implRes = await invokeAgent({
      config: attemptConfig,
      state,
      logger: log,
      role: "implementer",
      tier,
      prompt,
      worktreePath: attemptWt.worktreePath,
      baseRepoPath: attemptWt.basePath,
      readOnly: false,
      signal,
    });
    let gateA = null;
    const json = extractFinalJson(implRes.stdout);
    if (implRes.ok && !signal.aborted && (!json?.status || json.status === "completed")) {
      const diff = await getDiffSummary(attemptWt.worktreePath, repoConfig.defaultBranch);
      if (diff.changedFiles.length > 0 && !signal.aborted) {
        gateA = await runGateA({
          config,
          repoConfig,
          issue,
          enforceSize: true,
          worktreePath: attemptWt.worktreePath,
          baseRepoPath: attemptWt.basePath,
          changedFiles: diff.changedFiles,
          logger: log,
        });
      }
    }
    // A loser that was still running when the winner finished cleans up after itself.
    if (signal.aborted) await removeIssueWorktree(attemptWt.basePath, attemptWt.worktreePath, { force: true });
    return { wt: attemptWt, implRes, gateA };
  };
  log.info("implementer_race_start", { drivers });
  const { winner, results } = await raceAttempts(
    worktrees.map((attemptWt, idx) => attempt(attemptWt, drivers[idx])),
    (r) => Boolean(r?.gateA?.passed)
  );
  const chosen = winner || results.find((r) => r?.wt === wt && r.implRes) || results.find((r) => r?.implRes);
  const chosenWt = chosen?.wt || wt;
  results.forEach((r, idx) => {
    // Finished losers are removed here; still-running ones removed themselves above.
    if (r && worktrees[idx] !== chosenWt) {
      void removeIssueWorktree(worktrees[idx].basePath, worktrees[idx].worktreePath, { force: true });
    }
  });
  log.info("implementer_race_done", { winner: chosen?.implRes?.driver || null, gateAPassed: Boolean(winner) });
  return { implRes: chosen?.implRes || { ok: false, rateLimited: false, stdout: "", stderr: "Implementer race produced no result" }, wt: chosenWt, gateA: winner ? chosen.gateA : null };
}

/** Current `origin/<default>` commit of the warm base checkout ("" when unavailable). */
async function readBaseBranchSha(config, repoConfig) {
  if (!config.runtime?.reposDir) return "";
  const res = await runCmd("git", ["rev-parse", `origin/${repoConfig.defaultBranch || "main"}`], {
    cwd: path.join(config.runtime.reposDir, repoConfig.name),
    timeoutMs: 10_000,
  });
  return res.code === 0 ? res.stdout.trim() : "";
}

/**
 * Self-healing blocked-item selector:
 * Automatically re-queues at most ONCE (`autoUnblockCount < 1`) when new commits land on
 * `main` (e.g. a broken shared test stub was fixed) OR after 2h for transient infra blocks,
 * while never auto-unblocking policy/approval blocks (`gate-integrity`, `needs_owner_approval`).
 */
/**
 * Was this issue moved from "blocked" back to "implementing" by the automatic retry, with nothing done since?
 * The retry used to do that to issues the research agent had handed to the owner. They kept the label that says
 * they wait for the owner, so nothing resumed them, and their record said "implementing": #1039 and #1041 sat like
 * that for nine hours, shown as stuck work and counted as build time.
 * @param {Array<{ at?: string, type?: string, data?: any }>} events
 */
export function autoRetriedWithoutWork(events = []) {
  const sorted = [...events].sort((a, b) => String(a?.at || "").localeCompare(String(b?.at || "")));
  let last = -1;
  for (let i = 0; i < sorted.length; i++) if (sorted[i]?.type === "stage") last = i;
  if (last < 0) return false;
  const stage = sorted[last];
  if (stage.data?.from !== "blocked" || stage.data?.to !== "implementing") return false;
  const after = sorted.slice(last + 1);
  const at = Date.parse(stage.at || "") || 0;
  const healed = after.some((e) => e.type === "log" && e.data?.event === "self_heal_auto_unblock_blocked_item" && Math.abs((Date.parse(e.at || "") || 0) - at) < 60_000);
  const worked = after.some((e) => e.type === "durable_step" || (e.type === "log" && /^(agent_invoke_|gate_a_|issue_claim)/.test(String(e.data?.event || ""))));
  return healed && !worked;
}

/**
 * What an agent is told when its branch no longer merges with the default branch. The merge at the start of a step
 * was undone on a conflict and nobody was told: in three days 74 of 102 such merges ended that way, the branches
 * went on from an old base, and the conflict came back at the pull request, where it cost a rebuild from scratch.
 * @param {{ reason?: string, behind?: number, conflictedFiles?: string[] }} sync
 * @param {string} defaultBranch
 */
export function mainConflictPromptNote(sync, defaultBranch = "main") {
  if (sync?.reason !== "conflict") return "";
  const files = (sync.conflictedFiles || []).slice(0, 20);
  return [
    `## This branch no longer merges with ${defaultBranch} (do this first)`,
    `The branch is ${sync.behind || "some"} commit(s) behind origin/${defaultBranch} and merging it gives conflicts${files.length ? ` in:\n${files.map((f) => `- ${f}`).join("\n")}` : "."}`,
    `Before any other work: commit what is in the worktree, run \`git merge origin/${defaultBranch}\`, and resolve every conflict so that both ${defaultBranch}'s changes and this branch's changes are kept. Do not hand-merge a generated file: take either side and run its generator again. Then run the tests of the packages the conflicts touched, and commit the merge. A branch that does not merge cannot become a pull request.`,
  ].join("\n");
}

export function selectAutoUnblockCandidates({
  repoFull,
  state,
  currentMainSha = "",
  nowMs = Date.now(),
  maxAutoUnblocks = 1,
}) {
  const out = [];
  for (const item of state?.listItems?.() || []) {
    if (repoFull && item.repo !== repoFull) continue;
    if (item.stage !== "blocked" || item.deferred) continue;
    if ((item.autoUnblockCount || 0) >= maxAutoUnblocks) continue;
    const reason = String(item.reason || "");
    if (/gate-integrity|Forbidden gate\/config|needs_owner_approval/i.test(reason)) continue;
    // The research agent asked the owner a question about it: a new commit on main does not answer the question.
    if (item.unblock?.action === "needs_owner") continue;

    const mainAdvanced =
      Boolean(currentMainSha) &&
      Boolean(item.blockedBaseSha) &&
      currentMainSha !== item.blockedBaseSha;
    const updatedMs = Date.parse(item.updatedAt || "") || 0;
    const transientCooled = isInfraGateFailure(reason) && updatedMs > 0 && nowMs - updatedMs >= 2 * 60 * 60 * 1000;

    if (mainAdvanced || transientCooled) {
      out.push({ item, trigger: mainAdvanced ? "main_advanced" : "transient_infra_retry" });
    }
  }
  return out;
}

async function markBlocked(config, repoConfig, issueNumber, state, detail, baseSha = "") {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const item = state.getItem(repoFull, issueNumber);
  // Record the main commit this failure was observed on so the self-heal sweep
  // (selectAutoUnblockCandidates) can retry once after main advances.
  const observedBaseSha = baseSha || (await readBaseBranchSha(config, repoConfig));
  if (item?.draftPr && item?.prNumber) {
    // The draft pull request stays open. A block is now researched within minutes and the work usually goes on, and
    // closing the draft each time meant closing and reopening the same pull request over and over (#1130: four
    // times in a day). The record lets go of it, so the next attempt finds and reuses the open draft by its branch.
    // FACTORY_CLOSE_DRAFT_ON_BLOCK=true closes it as before.
    if (process.env.FACTORY_CLOSE_DRAFT_ON_BLOCK === "true") {
      await closePullRequest(
        repoConfig.owner,
        repoConfig.name,
        item.prNumber,
        "Closing this factory draft: the issue is blocked. The branch is kept so work can resume."
      ).catch(() => {});
    }
    state.upsertItem(repoFull, issueNumber, { prNumber: null, prUrl: null, draftPr: false });
  }
  // A block that repeats the same failure (or uses up the attempt budget) also asks the owner, with a summary.
  const seen = recordFailure(state, repoFull, issueNumber, { stage: "blocked", text: detail });
  const repeating = shouldStop(seen);
  // The record first, GitHub second. When the label edit succeeded and the comment then failed, the throw left the
  // label "blocked" with the record still "implementing": the step was re-run, and afterwards nothing looked at the
  // issue again. A failed label edit is repaired by the reconciler (record blocked, label missing).
  state.upsertItem(repoFull, issueNumber, {
    stage: "blocked",
    reason: String(detail || "").slice(0, 4000),
    blockedBaseSha: observedBaseSha || item?.blockedBaseSha || "",
    autoUnblockCount: item?.autoUnblockCount || 0,
  });
  await editIssueLabels(repoConfig.owner, repoConfig.name, issueNumber, {
    add: [config.labels.blocked, ...(repeating ? [config.labels.needsApproval] : [])],
    remove: [config.labels.inProgress],
  }).catch(() => {});
  await commentOnIssue(
    repoConfig.owner,
    repoConfig.name,
    issueNumber,
    `### Factory Blocked\n\n${detail}${
      repeating ? `\n\n**This keeps failing the same way**, so retrying alone will not help:\n${failureSummary(state.getItem(repoFull, issueNumber))}\n\nRetry with instructions, redesign, or close it from Mission Control.` : ""
    }\n\n_Worktree cleaned up; continuing with remaining unblocked subtasks._`
  ).catch(() => {});
  if (config?.runtime?.stateFile) {
    new LessonsAndEvalsStore(path.join(path.dirname(config.runtime.stateFile), "lessons.json")).addLesson(repoFull, {
      source: "blocked",
      rule: `Issue #${issueNumber} was blocked: ${String(detail || "").replace(/\s+/g, " ").slice(0, 300)}`,
      issueNumber,
    });
  }
  state.upsertItem(repoFull, issueNumber, {
    stage: "blocked",
    reason: String(detail || "").slice(0, 4000),
    blockedBaseSha: observedBaseSha || item?.blockedBaseSha || "",
    autoUnblockCount: item?.autoUnblockCount || 0,
  });
  try {
    setOutcome(state, repoFull, issueNumber, "blocked", { blockedReason: String(detail || "").slice(0, 300) });
    // A code-caused block becomes a regression case, with what the agent tried (from its saved output).
    const blockClass = classifyBlock(String(detail || ""));
    if (blockClass.blockClass === "code") {
      const outputs = readAgentOutputs(issueNumber, { bytes: 60_000, limit: 3 });
      recordReplayCandidate(config.runtime.stateFile, {
        repo: repoFull,
        issue: issueNumber,
        blockKind: blockClass.blockKind,
        reason: String(detail || "").slice(0, 400),
        checkpointSha: state.getItem(repoFull, issueNumber)?.checkpointSha || null,
        trajectory: outputs.length ? summarizeTrajectory(outputs.map((o) => o.tail).join("\n")) : null,
      });
    }
  } catch {
    // Non-fatal eval telemetry recording
  }
}

let unblockResearchRunning = false;
/** Start one unblock-research sweep in the background unless one is running or no read-only CLI is free. */
export function startUnblockResearch({ config, repoConfig, state, logger = null, invoke = invokeAgent }) {
  if (unblockResearchRunning || !unblockResearchEnabled() || process.env.FACTORY_DRY_RUN === "true") return false;
  // Without a base checkout there is nothing to read; and nothing here may ever fail the pass that called it.
  if (!config?.runtime?.reposDir || noVerifierAvailable(config, state)) return false;
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const live = new Set((getLiveAgentsSnapshot().pipelines || []).filter((p) => p.repo === repoFull).map((p) => p.issueNumber));
  unblockResearchRunning = true;
  const basePath = path.join(config.runtime.reposDir, repoConfig.name);
  // First, at most every two weeks: the research agent writes the cross-cutting facts about the repository (kept on
  // the state volume, each checked against the file it cites). They become part of the cached project map.
  void refreshCuratedKnowledge({ config: buildResearchRuntimeConfig(config), repoConfig, basePath, invoke, extractJson: extractFinalJson, state, logger, takeBudget: () => takeResearchBudget(config.runtime.stateFile, "knowledge") })
    .catch(() => null)
    .then(() => getProjectKnowledge({ config, repoConfig, basePath }))
    .catch(() => "")
    .then((projectKnowledge) => researchBlockedIssues({
    config: buildResearchRuntimeConfig(config),
    repoConfig,
    state,
    logger,
    basePath,
    projectKnowledge,
    build: factoryBuildId(),
    // A plan may not send the next attempt to edit a file the issue is not allowed to change.
    planGuard: (plan, item) => keepPlanOffProtectedFiles(plan, protectedForIssue(repoConfig, item?.labels || [])),
    takeBudget: () => takeResearchBudget(config.runtime.stateFile, "unblock"),
    invoke,
    extractJson: extractFinalJson,
    api: { editIssueLabels, commentOnIssue, rerunFailedRuns, fetchIssueStates },
    deferForPrerequisites,
    live,
    evidenceFor: (item) => ({
      cause: blockCause(item.reason),
      failures: failureSummary(item) || "",
      outputs: readAgentOutputs(item.issueNumber, { bytes: 2500, limit: 2 }),
    }),
    onLesson: (repo, issue, lesson) => {
      if (config.runtime.stateFile) new LessonsAndEvalsStore(path.join(path.dirname(config.runtime.stateFile), "lessons.json")).addLesson(repo, { source: "unblock", rule: lesson, issueNumber: issue });
    },
    onHarnessGap: (repo, issue, gap) => {
      recordPapercuts(config.runtime.stateFile, { repo, issue, role: "research", papercuts: [gap] });
    },
  }))
    .catch((err) => logger?.warn?.("unblock_research_sweep_failed", { error: err instanceof Error ? err.message : String(err) }))
    .finally(() => {
      unblockResearchRunning = false;
    });
  return true;
}

/**
 * Continuous rolling worker pool (replaces wave barriers).
 * Keeps up to `maxParallel` slots saturated by refilling any freed slot the instant
 * a worker finishes, rather than waiting for the slowest task in a wave.
 */
export async function runRollingWorkerPool({
  maxParallel,
  maxItems,
  claimNext,
  runTask,
  onError = null,
  reserveDeploySlots = false,
}) {
  const limit = Math.max(1, Number(maxParallel) || 1);
  const cap = Math.max(1, Number(maxItems) || 1);
  const results = [];
  const inFlight = new Map();
  let launched = 0;
  let deferredApprovals = 0;
  const maxDeferredRefills = 5;
  let hitRateLimit = false;
  let slotSeq = 0;

  while (true) {
    while (!hitRateLimit && launched < cap && inFlight.size < limit) {
    const reservedForDeploy = reserveDeploySlots
      ? (getLiveAgentsSnapshot().pipelines || []).filter((p) => p.phase === "awaiting_deploy").length
      : 0;
    if (inFlight.size + reservedForDeploy >= limit) break;
      const activeIssues = [...inFlight.values()].map((entry) => entry.issue);
      const activeDriverCounts = {};
      for (const entry of inFlight.values()) {
        if (entry.driver) {
          activeDriverCounts[entry.driver] = (activeDriverCounts[entry.driver] || 0) + 1;
        }
      }

      const claimed = await claimNext({ activeIssues, activeDriverCounts });
      if (!claimed || !claimed.issue) break;

      const slotId = ++slotSeq;
      launched += 1;
      const entry = {
        slotId,
        issue: claimed.issue,
        driver: claimed.driver || null,
        promise: null,
      };

      entry.promise = Promise.resolve()
        .then(() => runTask(claimed))
        .then((res) => {
          results.push(res);
          if (res?.status === "rate_limited") {
            hitRateLimit = true;
          } else if (
            res?.status === "needs_owner_approval" &&
            deferredApprovals < maxDeferredRefills
          ) {
            // Defer human-approval items and immediately backfill this slot with a new item
            deferredApprovals += 1;
            launched = Math.max(0, launched - 1);
          }
          return { slotId, ok: true, res };
        })
        .catch((err) => {
          onError?.(err, claimed);
          return { slotId, ok: false, err };
        })
        .finally(() => {
          inFlight.delete(slotId);
        });

      inFlight.set(slotId, entry);
    }

    if (inFlight.size === 0) break;

    // Wait for the FIRST slot to finish so we immediately backfill it
    await Promise.race([...inFlight.values()].map((e) => e.promise));
  }

  return { results, hitRateLimit };
}

/**
 * Main closed-loop factory pass:
 *   1. Shepherd existing open factory PRs (CI, Devin/Cursor reviews, merge/park)
 *   2. Run a continuous rolling worker pool up to `concurrency` parallel slots,
 *      with automatic cross-epic backfilling so idle slots never wait on a wave barrier.
 *
 * @param {{
 *   config: any, repoConfig: any, epicNumber?: number | null, requireQueuedLabel?: boolean,
 *   maxSubtasks?: number, concurrency?: number, autoAdvanceEpic?: boolean, bypassDeployWait?: boolean,
 *   targetIssueNumber?: number | null, ignoreWipLimit?: boolean, onEpicAdvance?: ((epicNumber: number, title: string) => void) | null,
 *   state: any, logger: any
 * }} params
 */
export async function runFactoryPass({
  config,
  repoConfig,
  epicNumber,
  requireQueuedLabel = false,
  maxSubtasks = config.budgets.maxSubtasksPerRun,
  concurrency = config.runtime.concurrency || 2,
  autoAdvanceEpic = process.env.FACTORY_AUTO_ADVANCE_EPIC !== "false",
  bypassDeployWait = false,
  targetIssueNumber = null,
  ignoreWipLimit = false,
  onEpicAdvance = null,
  state,
  logger,
}) {
  // CLIs close to their usage limit: run fewer issues in parallel until their window resets.
  const nearLimit = Object.entries(state?.data?.driverHealth || {}).filter(([, h]) => h?.nearLimitUntil && Date.parse(h.nearLimitUntil) > Date.now()).map(([d]) => d);
  if (nearLimit.length && concurrency > 1) {
    concurrency = Math.max(1, concurrency - nearLimit.length);
    logger?.info?.("concurrency_reduced_near_limit", { drivers: nearLimit, concurrency });
  }
  const evalScorecards = config?.runtime?.stateFile
    ? new LessonsAndEvalsStore(
        path.join(path.dirname(config.runtime.stateFile), "lessons.json")
      ).getEvalSummary().byModel
    : null;

  // Paused by the owner: no pass does anything until work is resumed.
  if (isPaused(config?.runtime?.stateFile)) {
    logger?.info?.("factory_paused_pass_skipped", {});
    return { shepherdOutcomes: [], results: [], hitRateLimit: false, paused: true };
  }
  // Direct owner-triggered resume/approval for a specific issue runs immediately without waiting on unrelated PR deploys
  if (Number.isInteger(targetIssueNumber) && targetIssueNumber > 0) {
    const issue = await fetchSingleIssue(repoConfig.owner, repoConfig.name, targetIssueNumber);
    if (!issue || issue.state !== "OPEN") {
      const targetRepoFull = `${repoConfig.owner}/${repoConfig.name}`;
      if (issue?.state === "CLOSED" && state?.upsertItem) {
        state.upsertItem(targetRepoFull, targetIssueNumber, { stage: "closed" });
      }
      logger.warn("target_issue_not_open", {
        repo: targetRepoFull,
        issue: targetIssueNumber,
        state: issue?.state || "NOT_FOUND",
      });
      return { shepherdOutcomes: [], results: [] };
    }
    const epicObj = epicNumber
      ? await fetchSingleIssue(repoConfig.owner, repoConfig.name, epicNumber).catch(() => ({
          number: epicNumber,
          title: "",
          body: "",
        }))
      : null;
    const { assignments } = selectDistributedDrivers({
      config,
      state,
      count: 1,
      role: "implementer",
      evalScorecards,
    });
    const assigned = assignments[0];
    const targetConfig =
      assigned && !config.runtime.driverPinned
        ? {
            ...config,
            runtime: {
              ...config.runtime,
              implementerDriver: assigned.primary,
              implementerFailover: assigned.failover,
            },
          }
        : config;
    const res = await runIssue({
      config: targetConfig,
      repoConfig,
      epic: epicObj,
      issue,
      state,
      logger,
    });
    return { shepherdOutcomes: [], results: [res] };
  }

  const shepherdOutcomes = await shepherdOpenPrs({ config, repoConfig, state, logger });
  syncPipelinesWithTrackedItems(state.listItems?.() || []);
  {
    const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
    const dropped = dropQuietCards({ stageOf: (repo, n) => state.getItem(repo, n)?.stage, isHeld: isGloballyClaimed });
    for (const d of dropped) logger.warn("pipeline_card_dropped", { repo: d.repo, issue: d.issueNumber, step: d.step, quietMin: d.quietMin });
    // A working folder that is no longer a checkout is cleared now, not when the next step fails in it.
    const busy = new Set((getLiveAgentsSnapshot().workers || []).map((w) => w.issueNumber));
    const broken = await brokenWorktrees({ items: (state.listItems?.() || []).filter((it) => it.repo === repoFull), isBusy: (it) => busy.has(it.issueNumber) || isGloballyClaimed(repoFull, it.issueNumber) }).catch(() => []);
    for (const b of broken) {
      await clearBrokenWorktree(path.join(config.runtime.reposDir, repoConfig.name), config.runtime.worktreesDir, b.worktreePath).catch(() => {});
      logger.warn("worktree_broken_cleared", { repo: repoFull, issue: b.issueNumber, worktreePath: b.worktreePath });
    }
    // Issues the automatic retry took out of "waits for the owner" go back there.
    const live = new Set((getLiveAgentsSnapshot().pipelines || []).filter((p) => p.repo === repoFull).map((p) => p.issueNumber));
    for (const item of state.listItems?.() || []) {
      if (item.repo !== repoFull || item.stage !== "implementing" || item.unblock?.action !== "needs_owner" || !item.autoUnblockCount) continue;
      if (live.has(item.issueNumber) || isGloballyClaimed(repoFull, item.issueNumber)) continue;
      if (!autoRetriedWithoutWork(state.listEvents?.(repoFull, item.issueNumber, 80) || [])) continue;
      const failures = Array.isArray(item.failures) ? item.failures : [];
      state.upsertItem(repoFull, item.issueNumber, { stage: "blocked", reason: String(failures[failures.length - 1]?.text || "Waits for the owner's answer to the research agent's question.").slice(0, 4000) });
      await editIssueLabels(repoConfig.owner, repoConfig.name, item.issueNumber, { add: [config.labels.blocked] }).catch(() => {});
      logger.warn("owner_wait_restored", { repo: repoFull, issue: item.issueNumber });
    }
  }

  // Self-healing watchdog: auto-unblock eligible blocked items once after main advances or transient infra cooldown
  if (process.env.FACTORY_SELF_HEAL_BLOCKED !== "false") {
    try {
      const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
      const currentMainSha = await readBaseBranchSha(config, repoConfig);
      const unblockList = selectAutoUnblockCandidates({ repoFull, state, currentMainSha });
      for (const { item, trigger } of unblockList) {
        await editIssueLabels(repoConfig.owner, repoConfig.name, item.issueNumber, {
          remove: [config.labels.blocked],
        }).catch(() => {});
        state.upsertItem(repoFull, item.issueNumber, {
          stage: "implementing",
          autoUnblockCount: (item.autoUnblockCount || 0) + 1,
          reason: "",
        });
        logger.info("self_heal_auto_unblock_blocked_item", {
          repo: repoFull,
          issue: item.issueNumber,
          trigger,
        });
      }
    } catch {
      // Non-fatal self-heal sweep
    }
  }

  // If a code/config deploy failure auto-filed a P0 remediation issue, immediately auto-start fixing it
  const deployFixOutcome = shepherdOutcomes.find(
    (o) => o.action === "deploy_fix_issue_created" && Number.isInteger(o.fixIssueNumber) && o.fixIssueNumber > 0
  );
  if (deployFixOutcome) {
    const fixIssue = await fetchSingleIssue(
      repoConfig.owner,
      repoConfig.name,
      deployFixOutcome.fixIssueNumber
    ).catch(() => null);
    if (fixIssue && fixIssue.state === "OPEN") {
      const { assignments } = selectDistributedDrivers({
        config,
        state,
        count: 1,
        role: "implementer",
        evalScorecards,
      });
      const assigned = assignments[0];
      const fixConfig = assigned
        ? {
            ...config,
            runtime: {
              ...config.runtime,
              implementerDriver: assigned.primary,
              implementerFailover: assigned.failover,
            },
          }
        : config;
      logger.info("deploy_fix_auto_start", {
        repo: `${repoConfig.owner}/${repoConfig.name}`,
        fixIssue: fixIssue.number,
        sourcePr: deployFixOutcome.pr,
        driver: fixConfig.runtime.implementerDriver,
      });
      const fixRes = await runIssue({
        config: fixConfig,
        repoConfig,
        epic: null,
        issue: fixIssue,
        state,
        logger,
      });
      return { shepherdOutcomes, results: [fixRes] };
    }
  }

  // Pipelining is the default: new independent work starts while earlier PRs are in CI, review,
  // or deploy. FACTORY_WAIT_FOR_PR_DEPLOY=true restores one-PR-at-a-time.
  const waitForPrDeploy = !bypassDeployWait && process.env.FACTORY_WAIT_FOR_PR_DEPLOY === "true";
  const blockingActions = new Set([
    "ci_pending",
    "auto_merge_enabled",
    "updated_pr",
    "updated_branch_for_ci",
    "auto_merged",
    "deploy_pending",
    "deploy_rerun",
    "deploy_failed",
    "rate_limited",
    "devin_review_pending",
    "devin_review_comments",
  ]);
  void blockingActions;
  await releaseStaleClaims({ config, repoConfig, state, logger }).catch((err) =>
    logger.warn("stale_claims_release_failed", { error: err instanceof Error ? err.message : String(err) })
  );
  await healBlockedIssues({ config, repoConfig, state, logger }).catch((err) =>
    logger.warn("blocked_issue_heal_failed", { error: err instanceof Error ? err.message : String(err) })
  );
  await tendWaitingIssues({ config, repoConfig, state, logger }).catch((err) =>
    logger.warn("waiting_issues_tend_failed", { error: err instanceof Error ? err.message : String(err) })
  );
  await recoverForeignBlocks({ config, repoConfig, state, logger }).catch((err) =>
    logger.warn("foreign_blocks_recover_failed", { error: err instanceof Error ? err.message : String(err) })
  );
  // A block the research agent put down to the factory itself is tried once more after the factory has been updated.
  await retryFactoryFaults({
    config,
    repoConfig,
    state,
    logger,
    build: factoryBuildId(),
    api: { editIssueLabels, commentOnIssue },
    live: new Set((getLiveAgentsSnapshot().pipelines || []).filter((p) => p.repo === `${repoConfig.owner}/${repoConfig.name}`).map((p) => p.issueNumber)),
  }).catch((err) => logger.warn("factory_fault_retry_failed", { error: err instanceof Error ? err.message : String(err) }));
  // Blocked issues get a research run (diagnosis, then one next step) instead of waiting for the owner by default.
  // It runs beside the pass, one at a time, so claiming work never waits for it.
  try {
    startUnblockResearch({ config, repoConfig, state, logger });
  } catch (err) {
    logger?.warn?.("unblock_research_start_failed", { error: err instanceof Error ? err.message : String(err) });
  }
  const deployedIssues = shepherdOutcomes.filter((outcome) => outcome.action === "deployed");
  // Work-in-progress limit: issues whose PR is open, in review, or merged but not yet deployed
  // take up room. New issues start only while there is room, so open PRs get merged and deployed
  // before more work piles up behind them (FACTORY_MAX_OPEN_PRS; fixes for failed deploys bypass it).
  const repoFullForWip = `${repoConfig.owner}/${repoConfig.name}`;
  const openPrItems = openPrWorkItems(state, repoFullForWip);
  const wipLimit = ignoreWipLimit ? 0 : resolveWipLimit(config?.runtime?.concurrency || concurrency);
  const wipRoom = wipLimit === 0 ? Infinity : wipLimit - openPrItems.length;
  if (!bypassDeployWait && wipRoom <= 0) {
    const open = openPrItems.map((it) => ({ issue: it.issueNumber, pr: it.prNumber ?? null, stage: it.stage }));
    logger.info("factory_waiting_on_open_prs", { repo: repoFullForWip, limit: wipLimit, open });
    return { shepherdOutcomes, results: [], waitingOnOpenPrs: open, wipLimit };
  }
  if (deployedIssues.length > 0) {
    logger.info("factory_refill_after_deploy", {
      repo: `${repoConfig.owner}/${repoConfig.name}`,
      deployed: deployedIssues.map((outcome) => outcome.issue),
    });
  }

  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  // Warm the shared package store in the background when the lockfile changed, so Gate A installs are quick.
  void warmDependencyStore({ config, repoConfig, logger }).catch(() => {});
  const maxParallel = Math.max(1, Math.min(Number(concurrency) || 1, bypassDeployWait ? Infinity : wipRoom));
  let activeEpicNumber = epicNumber ?? null;
  const triedEpics = new Set(activeEpicNumber ? [activeEpicNumber] : []);
  const claimedIssueNumbers = new Set();
  const backfillEnabled = process.env.FACTORY_CROSS_EPIC_BACKFILL !== "false";

  const assignDriver = (activeDriverCounts) => {
    const { assignments, healthyPool } = selectDistributedDrivers({
      config,
      state,
      count: 1,
      role: "implementer",
      activeDriverCounts,
      evalScorecards,
    });
    return { assignment: assignments[0] || null, healthyPool };
  };

  // No healthy CLI: shepherd may still run, but do not claim/resume coding work (avoids
  // claim → pause → immediate refill thrash that interrupts the live pipeline).
  const { healthyPool: implementerPool } = selectDistributedDrivers({
    config,
    state,
    count: 1,
    role: "implementer",
    evalScorecards,
  });
  if (implementerPool.length === 0) {
    logger.warn("factory_pausing_all_drivers_rate_limited", { reason: "no_healthy_implementer" });
    return { shepherdOutcomes, results: [], hitRateLimit: true };
  }

  // Issues whose PRs are still in flight count as active, so area-overlap rules keep
  // pipelined work from colliding with them.
  const inFlightPrIssues = (state.listItems?.() || [])
    .filter((it) => it.repo === repoFull && ["pr_open", "ready_for_review", "merged", "monitoring_deploy"].includes(it.stage))
    .map((it) => ({ number: it.issueNumber, labels: it.labels || [] }));
  const ownerOrder = readEpicOrder(config?.runtime?.stateFile || "");
  const tryClaimFromEpic = async (targetEpicNum, activeIssues, insideOnly = false) => {
    const loaded = await loadBacklogPlan({
      config,
      repoConfig,
      epicNumber: targetEpicNum,
      requireQueuedLabel,
      activeIssues: [...activeIssues, ...inFlightPrIssues],
      state,
      parkedLabels: parkedLabelsFor(repoConfig, config?.runtime?.stateFile),
    });
    recordNotStarted({ state, repoFull, skipped: loaded?.plan?.skipped || [], queuedLabel: config.labels.queued, logger });
    const deferredIssueNumbers = new Set(
      (state.listItems?.() || [])
        .filter((item) => item.deferred && item.repo === repoFull)
        .map((item) => item.issueNumber)
    );
    const livePipelineNumbers = new Set(
      (getLiveAgentsSnapshot().pipelines || [])
        .filter((p) => p.repo === repoFull && Number.isInteger(p.issueNumber))
        .map((p) => p.issueNumber)
    );
    const isClaimedElsewhere = (num) =>
      claimedIssueNumbers.has(num) ||
      deferredIssueNumbers.has(num) ||
      livePipelineNumbers.has(num) ||
      isGloballyClaimed(repoFull, num);

    // Started work is finished first wherever it lives: also issues of other epics, which this epic's list lacks.
    const outside = await loadStartedOutsideEpic({ repoConfig, state, knownNumbers: new Set((loaded.issues || []).map((i) => i.number)) }).catch(() => []);
    // Parked issues (horizon:next, horizon:later, ...) stay parked, also when they hold started work: a rebuilt
    // issue counts as started, and #968 and #1248 were started that way while parked.
    const parkedNow = parkedLabelsFor(repoConfig, config?.runtime?.stateFile);
    const interrupted = findInterruptedResumableIssues({
      repoFull,
      issues: [...(loaded.issues || []), ...outside],
      state,
      labelsConfig: config.labels,
    }).filter((i) => !isClaimedElsewhere(i.number) && !parkedBy((i.labels || []).map((l) => (typeof l === "string" ? l : l?.name)), parkedNow));

    // The epic in focus comes first. Started work outside it used to be resumed before anything in the epic, so a
    // focus on one epic still spent its slots on another epic's unfinished issues.
    const epicNumbers = new Set((loaded.issues || []).map((i) => i.number));
    const recorded = (state.listItems?.() || []).filter((it) => it.repo === repoFull);
    // An issue that only declares "Depends on #N" in its text has no record yet: its dependencies count as well.
    const declared = (loaded.plan.skipped || [])
      .filter((s) => s.reason === "waiting_on_dependencies" && s.openDeps?.length && !recorded.some((it) => it.issueNumber === s.issue.number && it.waitingOn?.length))
      .map((s) => ({ issueNumber: s.issue.number, stage: "waiting_dependency", waitingOn: s.openDeps }));
    const repoItems = [...recorded, ...declared];
    // Groundwork that lives outside the epic and has not been started is not in the epic's list, so nothing here
    // could claim it: the epic's issues waited for work that only another epic's pass would ever start.
    const outsideGroundwork = await loadOutsideGroundwork({ config, repoConfig, epicNumbers, items: repoItems, skip: new Set(interrupted.map((i) => i.number)) }).catch(() => []);
    const pick = pickNextClaim({
      interrupted,
      eligible: loaded.plan.eligible.map((e) => e.issue).filter((i) => !isClaimedElsewhere(i.number)),
      groundworkEligible: outsideGroundwork.filter((i) => !isClaimedElsewhere(i.number)),
      epicNumbers,
      items: repoItems,
      ...(insideOnly ? { strict: true } : {}),
    });
    if (pick.issue && pick.why !== lastPickWhy.get(pick.issue.number)) {
      lastPickWhy.set(pick.issue.number, pick.why);
      logger.info("claim_order", { repo: repoFull, issue: pick.issue.number, why: pick.why, epic: targetEpicNum });
    }
    return { loaded, issue: pick.issue, resumedInterrupted: pick.resumed };
  };

  const { results, hitRateLimit } = await runRollingWorkerPool({
    maxParallel,
    maxItems: maxSubtasks,
    reserveDeploySlots: waitForPrDeploy,
    claimNext: async ({ activeIssues, activeDriverCounts }) => {
      // One limit for the whole process: builds claimed by any pass, or still coding after a restart resumed them.
      const slotsAllowClaim = () => {
        const cap = Number(config.runtime.concurrency) || 2;
        const codingPipelines = usedBuildSlots({ pipelines: getLiveAgentsSnapshot().pipelines || [], stageOf: (p) => state.getItem?.(p.repo, p.issueNumber)?.stage });
        const ok = withinBuildSlots({ claimed: globalClaimCount(repoFull), codingPipelines, cap });
        if (!ok) logger.info("claim_skipped_slots_full", { repo: repoFull, cap, claimed: globalClaimCount(repoFull), codingPipelines });
        return ok;
      };
      // 1. Try primary active Epic first
      const { assignment: precheck, healthyPool } = assignDriver(activeDriverCounts);
      if (!precheck || healthyPool.length === 0) {
        return null;
      }
      // Claim one picked issue: reserve it, check the build limit and a CLI, and start its card. Returns the task, or
      // null to stop this pass (no slot or no CLI), or undefined when the issue was taken by another pass meanwhile.
      const claimIt = (picked, epicObj) => {
        if (!picked?.issue || !reserveGlobalIssueClaim(repoFull, picked.issue.number)) return undefined;
        if (!slotsAllowClaim()) {
          releaseGlobalIssueClaim(repoFull, picked.issue.number);
          return null;
        }
        claimedIssueNumbers.add(picked.issue.number);
        const { assignment: assigned } = assignDriver(activeDriverCounts);
        if (!assigned) {
          releaseGlobalIssueClaim(repoFull, picked.issue.number);
          claimedIssueNumbers.delete(picked.issue.number);
          return null;
        }
        startIssuePipeline({ repo: repoFull, issueNumber: picked.issue.number, title: picked.issue.title, tier: selectModelTier(picked.issue.labels) });
        if (picked.resumedInterrupted) logger.info("run_next_prioritized_interrupted", { repo: repoFull, issues: [picked.issue.number] });
        return { issue: picked.issue, epic: epicObj, assigned, driver: assigned.primary || config.runtime.implementerDriver };
      };

      // 0. Issues the owner pinned come first, in the order given.
      for (const n of ownerOrder.pinned) {
        if (claimedIssueNumbers.has(n) || isGloballyClaimed(repoFull, n)) continue;
        const live = (getLiveAgentsSnapshot().pipelines || []).some((p) => p.repo === repoFull && p.issueNumber === n);
        const issue = await fetchSingleIssue(repoConfig.owner, repoConfig.name, n).catch(() => null);
        if (!pinnedStartable({ issue, item: state.getItem?.(repoFull, n), labels: config.labels, running: live })) continue;
        const why = "pinned by the owner";
        if (lastPickWhy.get(n) !== why) {
          lastPickWhy.set(n, why);
          logger.info("claim_order", { repo: repoFull, issue: n, why });
        }
        const task = claimIt({ issue: { ...issue, number: n }, resumedInterrupted: isStartedItem(state.getItem?.(repoFull, n)) }, null);
        if (task !== undefined) return task;
      }

      // 1. The owner's epics in order (the focus epic first). Each is asked only for its own work, so a later epic in
      //    the list is not pre-empted by another epic's started work.
      const order = orderedEpics(activeEpicNumber, ownerOrder.epics);
      let primary = null;
      for (const epicNum of order.length ? order : [activeEpicNumber]) {
        const res = await tryClaimFromEpic(epicNum, activeIssues, order.length > 1).catch(() => null);
        if (!res) continue;
        if (!primary) primary = res;
        const task = claimIt(res, res.loaded.epic);
        if (task !== undefined) return task;
      }
      if (!primary) return null;
      // Nothing in the ordered epics: started work outside them may finish (pickNextClaim's own rule 4).
      if (order.length > 1) {
        const outside = await tryClaimFromEpic(activeEpicNumber, activeIssues, false).catch(() => null);
        const task = outside ? claimIt(outside, outside.loaded.epic) : undefined;
        if (task !== undefined) return task;
      }

      // 2. If primary Epic has nothing running and nothing eligible, auto-close if complete
      const { epic, issues, plan } = primary.loaded;
      if (
        activeIssues.length === 0 &&
        epic &&
        String(epic.state || "OPEN").toUpperCase() === "OPEN" &&
        issues.length > 0 &&
        issues.every((i) => String(i.state || "").toUpperCase() === "CLOSED")
      ) {
        await closeIssue(
          repoConfig.owner,
          repoConfig.name,
          epic.number,
          `### Factory Auto-Closed Epic\n\nAll ${issues.length}/${issues.length} sub-issues in Epic #${epic.number} are completed and closed.`
        ).catch(() => {});
        logger.info("epic_auto_closed_complete", {
          repo: repoFull,
          epic: epic.number,
          completedCount: issues.length,
        });
        await sendFactoryAlert({
          event: "epic_completed",
          repo: repoFull,
          title: `Epic #${epic.number} completed (${issues.length}/${issues.length} sub-issues)`,
          detail: epic.title || "",
          url: `https://github.com/${repoFull}/issues/${epic.number}`,
          severity: "info",
          logger,
        });
      }

      // 3. Cross-Epic Backfill (when slots are idle) or Auto-Advance (when primary Epic is empty)
      // With FACTORY_FOCUS_STRICT=true, work outside the focus epic is not started to fill an idle slot: it waits
      // until the focus epic is finished. (The focus epic's own groundwork in other epics is still picked, above.)
      const focusDone = issues.length > 0 && issues.every((i) => String(i.state || "").toUpperCase() === "CLOSED");
      if (process.env.FACTORY_FOCUS_STRICT === "true" && !focusDone && ownerOrder.epics.length === 0) {
        if (activeIssues.length === 0 && lastPickWhy.get(0) !== "strict") {
          lastPickWhy.set(0, "strict");
          logger.info("focus_strict_slot_left_idle", { repo: repoFull, epic: activeEpicNumber, skippedCount: plan.skipped.length });
        }
        return null;
      }
      if ((autoAdvanceEpic || backfillEnabled) && activeEpicNumber) {
        const openEpics = await fetchOpenEpics(repoConfig.owner, repoConfig.name).catch(() => []);
        const candidates = openEpics.filter(
          (ep) =>
            ep.number !== activeEpicNumber &&
            ep.progress?.total > 0 &&
            ep.progress.completed < ep.progress.total
        );
        for (const cand of candidates) {
          const candClaim = await tryClaimFromEpic(cand.number, activeIssues).catch(() => null);
          if (candClaim?.issue && reserveGlobalIssueClaim(repoFull, candClaim.issue.number)) {
            if (!slotsAllowClaim()) {
              releaseGlobalIssueClaim(repoFull, candClaim.issue.number);
              return null;
            }
            claimedIssueNumbers.add(candClaim.issue.number);
            const { assignment: assigned } = assignDriver(activeDriverCounts);
            if (!assigned) {
              releaseGlobalIssueClaim(repoFull, candClaim.issue.number);
              claimedIssueNumbers.delete(candClaim.issue.number);
              return null;
            }
            startIssuePipeline({
              repo: repoFull,
              issueNumber: candClaim.issue.number,
              title: candClaim.issue.title,
              tier: selectModelTier(candClaim.issue.labels),
            });
            // The focus moves to another epic only when the epic in focus is finished (every issue closed). It used to
            // move whenever that epic had nothing to start at the moment (issues deferred, parked or waiting for the
            // owner), which rewrote the owner's focus: on 29 Nov it went from the Scale epic to the browser E2E epic by
            // itself. Until the epic is finished, other epics only fill idle slots; the focus stays where it was put.
            const focusFinished = issues.length > 0 && issues.every((i) => String(i.state || "").toUpperCase() === "CLOSED");
            if (focusFinished && activeIssues.length === 0 && autoAdvanceEpic && !triedEpics.has(cand.number)) {
              const fromEpic = activeEpicNumber;
              activeEpicNumber = cand.number;
              triedEpics.add(cand.number);
              logger.info("epic_auto_advanced", {
                repo: repoFull,
                fromEpic,
                toEpic: cand.number,
                title: cand.title,
                eligibleCount: candClaim.loaded.plan.eligible.length,
              });
              try {
                onEpicAdvance?.(cand.number, cand.title);
              } catch {
                // Non-fatal focus persistence hook
              }
            } else {
              logger.info("cross_epic_slot_backfill", {
                repo: repoFull,
                primaryEpic: activeEpicNumber,
                backfillEpic: cand.number,
                issue: candClaim.issue.number,
                driver: assigned.primary || config.runtime.implementerDriver,
              });
            }
            return {
              issue: candClaim.issue,
              epic: candClaim.loaded.epic,
              assigned,
              driver: assigned.primary || config.runtime.implementerDriver,
            };
          }
        }
      }

      // 4. With an owner's epic order, an empty queue in those epics falls back to any queued issue, also one that
      //    belongs to no epic. Backfill above walks epics only, so #1257, #933 and #633 (queued, no epic) were never
      //    started while the factory reported an empty queue with slots free.
      if (ownerOrder.epics.length > 0) {
        const any = await tryClaimFromEpic(null, activeIssues, false).catch(() => null);
        const task = any ? claimIt(any, null) : undefined;
        if (task !== undefined) return task;
      }

      if (activeIssues.length === 0) {
        logger.info("factory_queue_empty", {
          repo: repoFull,
          epic: activeEpicNumber ?? null,
          skippedCount: plan.skipped.length,
        });
      }
      return null;
    },
    runTask: async ({ issue, epic: issueEpic, assigned: scheduled }) => {
      // Per-kind routing: the CLI with the best record on this issue's packages implements it (needs evidence).
      let assigned = scheduled;
      if (scheduled && !config.runtime.driverPinned && process.env.FACTORY_KIND_ROUTING !== "false") {
        const chain = [scheduled.primary, ...String(scheduled.failover || "").split(",")].map((d) => String(d).trim()).filter(Boolean);
        const packages = extractLessonMetadata(`${issue.title || ""}\n${issue.body || ""}`).packages;
        const better = bestImplementerForPackages(state, repoFull, packages, chain, scheduled.primary);
        if (better) {
          assigned = { ...scheduled, primary: better, failover: chain.filter((d) => d !== better).join(",") };
          logger.info("kind_routing", { issue: issue.number, packages, from: scheduled.primary, to: better });
        }
      }
      const issueConfig =
        assigned && !config.runtime.driverPinned
          ? {
              ...config,
              runtime: {
                ...config.runtime,
                implementerDriver: assigned.primary,
                implementerFailover: assigned.failover,
              },
            }
          : config;
      logger.info("rolling_pool_slot_start", {
        repo: repoFull,
        issue: issue.number,
        driver: issueConfig.runtime.implementerDriver,
        epic: issueEpic?.number ?? null,
      });
      try {
        return await runIssue({
          config: issueConfig,
          repoConfig,
          epic: issueEpic,
          issue,
          state,
          logger,
        });
      } finally {
        releaseGlobalIssueClaim(repoFull, issue.number);
      }
    },
    onError: (err, claimed) => {
      logger.error("parallel_issue_error", {
        issue: claimed?.issue?.number ?? null,
        error: err instanceof Error ? err.message : String(err),
      });
      if (claimed?.issue?.number) {
        void stopRepeatingPipelineError({ config, repoConfig, state, issueNumber: claimed.issue.number, err, logger }).catch(() => {});
      }
    },
  });

  if (hitRateLimit) {
    logger.warn("factory_pausing_all_drivers_rate_limited");
  }

  // Keep a pre-warmed checkout of main ready for the next issue (in the background).
  if (process.env.FACTORY_WARM_POOL !== "0") {
    void ensureWarmWorktrees({
      reposDir: config.runtime.reposDir,
      worktreesDir: config.runtime.worktreesDir,
      repoConfig,
      install: repoConfig.installCmd
        ? async (dir) => (await runInSandbox({ runtime: config.runtime, worktreePath: dir, baseRepoPath: path.join(config.runtime.reposDir, repoConfig.name), shellCmd: repoConfig.installCmd, timeoutMs: 15 * 60_000 }).catch(() => ({ code: 1 }))).code === 0
        : null,
    }).catch((err) => logger.warn("warm_pool_failed", { error: err instanceof Error ? err.message : String(err) }));
  }

  return { shepherdOutcomes, results, hitRateLimit: Boolean(hitRateLimit) };
}

const warmedLockfiles = new Map();

/** Install in the base checkout whenever its lockfile changes, so worktree installs hit a warm store. */
export async function warmDependencyStore({ config, repoConfig, logger = null, runner = runInSandbox }) {
  if (!repoConfig?.installCmd || process.env.FACTORY_PREWARM_DEPS === "false") return false;
  const basePath = path.join(config.runtime.reposDir, repoConfig.name);
  const lock = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock"].map((f) => path.join(basePath, f)).find((f) => fs.existsSync(f));
  if (!lock) return false;
  const key = `${repoConfig.owner}/${repoConfig.name}`;
  const hash = crypto.createHash("sha256").update(fs.readFileSync(lock)).digest("hex");
  if (warmedLockfiles.get(key) === hash || warmedLockfiles.get(key) === "running") return false;
  warmedLockfiles.set(key, "running");
  const res = await runner({ runtime: config.runtime, worktreePath: basePath, baseRepoPath: basePath, shellCmd: repoConfig.installCmd, timeoutMs: 15 * 60_000 }).catch(() => ({ code: 1 }));
  warmedLockfiles.set(key, res.code === 0 ? hash : "");
  logger?.info?.("deps_prewarm", { repo: key, ok: res.code === 0 });
  return res.code === 0;
}

/** Add (or extend) the factory's "Depends on #N" block in an issue body; the scheduler reads it. */
export function withDependencies(body, deps) {
  const re = /<!-- factory:deps -->([\s\S]*?)<!-- \/factory:deps -->/;
  const existing = [...String(re.exec(String(body || ""))?.[1] || "").matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
  const all = [...new Set([...existing, ...deps])].sort((a, b) => a - b);
  const block = `<!-- factory:deps -->\n${all.map((n) => `Depends on #${n}`).join("\n")}\n<!-- /factory:deps -->`;
  return re.test(String(body || "")) ? String(body).replace(re, block) : `${String(body || "").trimEnd()}\n\n${block}`;
}

/**
 * An issue that needs other work first waits in the queue instead of being blocked: missing work gets
 * its own issue, the dependency is declared in the issue body (so the scheduler holds it back and builds
 * the prerequisites first), and it is picked up again automatically once they are closed.
 */
export async function deferForPrerequisites({ config, repoConfig, issue, state, reason = "", existing = [], missing = [], epic = null, log = null }) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const { owner, name } = repoConfig;
  const keepLabels = (issue.labels || []).filter((l) => !String(l).startsWith("factory:") && l !== config.labels.needsApproval);
  const created = [];
  for (const p of missing.slice(0, 3)) {
    const made = await createIssue(owner, name, {
      title: String(p.title).slice(0, 200),
      body: `${String(p.body || "").trim()}\n\nNeeded by #${issue.number}: the factory found this must land first.`,
      labels: [...new Set([...keepLabels, config.labels.queued])],
    }).catch(() => null);
    if (made?.number) {
      created.push(made.number);
      // The missing work belongs to the same epic as the issue that needs it.
      if (epic?.number && !made.duplicate) await linkSubIssue(owner, name, epic.number, made.number).catch(() => {});
    }
  }
  const waitingOn = [...new Set([...existing, ...created])];
  if (waitingOn.length === 0) return [];
  // Work that was approved cannot wait on work nobody will start: prerequisites that are open but not in the queue
  // are queued (see queuePrerequisites for what is left alone).
  await queuePrerequisites({ config, repoConfig, numbers: existing, log }).catch(() => []);
  const current = await fetchIssueForUpdate(owner, name, issue.number).catch(() => null);
  if (current) await editIssueBody(owner, name, issue.number, withDependencies(current.body, waitingOn)).catch(() => {});
  const item = state.getItem(repoFull, issue.number);
  if (item?.draftPr && item?.prNumber) {
    await closePullRequest(owner, name, item.prNumber, "Closing this factory draft: the issue is waiting for prerequisites.").catch(() => {});
  }
  await editIssueLabels(owner, name, issue.number, { add: [config.labels.queued], remove: [config.labels.inProgress, config.labels.blocked] }).catch(() => {});
  const list = waitingOn.map((n) => `#${n}`).join(", ");
  const why = String(reason || "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, 900);
  await commentOnIssue(
    owner,
    name,
    issue.number,
    `### Waiting for prerequisites\n\nThis issue needs ${list} first${why ? `: ${why}` : "."}\n\n${
      created.length ? `Opened ${created.map((n) => `#${n}`).join(", ")} for the missing work. ` : ""
    }The factory builds the prerequisites first and picks this issue up again automatically once they are closed.`
  ).catch(() => {});
  if (config?.runtime?.stateFile) {
    new LessonsAndEvalsStore(path.join(path.dirname(config.runtime.stateFile), "lessons.json")).addLesson(repoFull, {
      source: "dependency",
      rule: `Issue #${issue.number} needed ${list} first but did not declare it; plans must list dependencies (Depends on #N).`,
      issueNumber: issue.number,
    });
  }
  state.resetItem(repoFull, issue.number);
  state.upsertItem(repoFull, issue.number, {
    repo: repoFull,
    issueNumber: issue.number,
    title: issue.title || "",
    stage: "waiting_dependency",
    waitingOn,
    reason: `Waiting for ${list}${why ? `: ${why}` : ""}`.slice(0, 2000),
  });
  log?.info?.("issue_waiting_on_prerequisites", { issue: issue.number, waitingOn, created });
  return waitingOn;
}

/**
 * The one open issue that asks for the default branch to be fixed for a check and a set of packages: found by its
 * marker, or opened as a top-priority queued bug. Returns its number, or null when it could not be found or opened.
 */
export async function ensureMainBrokenIssue({ config, repoConfig, check, verdict, output, foundOn, find = findIssuesByMarker, create = createIssue, fetchIssue = fetchSingleIssue }) {
  const { owner, name } = repoConfig;
  const existing = await Promise.resolve(find(owner, name, mainBrokenMarker(check, verdict.packages))).catch(() => []);
  let closedBefore = false;
  for (const candidate of existing) {
    const current = await Promise.resolve(fetchIssue(owner, name, candidate.number)).catch(() => null);
    if (current?.state === "OPEN") return candidate.number;
    if (current?.state === "CLOSED") closedBefore = true;
  }
  // The same failure after its fix issue was closed is not the default branch (it was fixed, or was never broken):
  // no second issue is opened, so a wrong diagnosis cannot become a loop. The caller handles the failure as usual.
  if (closedBefore) return null;
  const spec = mainBrokenIssue({ check, verdict, output, branch: repoConfig.defaultBranch || "main", foundOn });
  const made = await Promise.resolve(create(owner, name, { ...spec, labels: ["bug", "priority:P0", config.labels.queued] })).catch(() => null);
  return made?.number || null;
}

/**
 * Put open prerequisites in the queue when nothing else will start them. Left alone: closed issues, epics, and issues
 * that are already queued or in progress, blocked, waiting for the owner, deferred or parked (the owner, or the
 * factory, has already said something about those). FACTORY_AUTO_QUEUE_PREREQUISITES=false turns it off.
 * @returns {Promise<number[]>} the issues that were queued
 */
export async function queuePrerequisites({ config, repoConfig, numbers = [], log = null, fetchIssue = fetchSingleIssue, editLabels = editIssueLabels, limit = 8 }) {
  if (process.env.FACTORY_AUTO_QUEUE_PREREQUISITES === "false") return [];
  const L = config.labels;
  const hands = new Set([L.queued, L.inProgress, L.blocked, L.needsApproval, L.readyForReview, "epic", "deferred", ...(repoConfig.parking?.labels || [])]);
  const queued = [];
  for (const n of [...new Set(numbers)].slice(0, limit)) {
    const dep = await Promise.resolve(fetchIssue(repoConfig.owner, repoConfig.name, n)).catch(() => null);
    if (!dep || dep.state !== "OPEN") continue;
    const labels = (dep.labels || []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean);
    if (labels.some((l) => hands.has(l)) && !labels.includes("unparked")) continue;
    await Promise.resolve(editLabels(repoConfig.owner, repoConfig.name, n, { add: [L.queued] })).catch(() => {});
    queued.push(n);
  }
  if (queued.length) log?.info?.("prerequisites_queued", { issues: queued });
  return queued;
}

/** Dependency cycles among waiting issues: each cycle as a list of issue numbers (a cycle never resolves by itself). */
export function findDependencyCycles(items = [], repoFull = null) {
  const graph = new Map();
  for (const it of items) {
    if (it.stage !== "waiting_dependency" || (repoFull && it.repo !== repoFull)) continue;
    graph.set(it.issueNumber, (it.waitingOn || []).map(Number).filter(Boolean));
  }
  const cycles = [];
  const seen = new Set();
  for (const start of graph.keys()) {
    const stack = [[start, [start]]];
    while (stack.length) {
      const [node, trail] = stack.pop();
      for (const next of graph.get(node) || []) {
        if (next === start) {
          const key = [...trail].sort((a, b) => a - b).join(",");
          if (!seen.has(key)) {
            seen.add(key);
            cycles.push(trail);
          }
        } else if (graph.has(next) && !trail.includes(next) && trail.length < 12) stack.push([next, [...trail, next]]);
      }
    }
  }
  return cycles;
}

/**
 * Keep waiting issues moving: queue their open prerequisites that nothing would start, and report dependency cycles
 * (each once) so they reach Needs you as a factory problem instead of waiting forever.
 */
export async function tendWaitingIssues({ config, repoConfig, state, logger = null, fetchIssue = fetchSingleIssue, editLabels = editIssueLabels }) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const waiting = (state.listItems?.() || []).filter((it) => it.repo === repoFull && it.stage === "waiting_dependency");
  const numbers = [...new Set(waiting.flatMap((it) => (it.waitingOn || []).map(Number).filter(Boolean)))];
  const waitingSet = new Set(waiting.map((it) => it.issueNumber));
  // A failed deploy waits on its fix issue in the same way: that issue must be in the queue.
  const deployFixes = (state.listItems?.() || []).filter((it) => it.repo === repoFull && it.stage === "deploy_failed" && it.deployFixIssueNumber).map((it) => Number(it.deployFixIssueNumber));
  const queued = await queuePrerequisites({ config, repoConfig, numbers: [...deployFixes, ...numbers.filter((n) => !waitingSet.has(n))], log: logger, fetchIssue, editLabels, limit: 30 });
  const groundwork = await tendGroundwork({ config, repoConfig, state, logger, fetchIssue, numbers }).catch((err) => {
    logger?.warn?.("groundwork_failed", { error: err instanceof Error ? err.message : String(err) });
    return null;
  });
  const cycles = findDependencyCycles(waiting, repoFull);
  for (const cycle of cycles) {
    recordPapercuts(config.runtime.stateFile, { repo: repoFull, issue: cycle[0], role: "scheduler", papercuts: [{ kind: "other", detail: `Dependency cycle: issues ${cycle.map((n) => `#${n}`).join(" -> ")} wait on each other and will never start`, suggestion: "Remove one Depends on line so one of them can be built first" }] });
  }
  if (cycles.length) logger?.warn?.("dependency_cycles", { cycles });
  // The same failure on several issues is the factory's problem, not theirs: one papercut instead of N blocked issues.
  const systemic = systemicFailures((state.listItems?.() || []).filter((it) => it.repo === repoFull));
  for (const s of systemic.slice(0, 3)) {
    recordPapercuts(config.runtime.stateFile, { repo: repoFull, issue: s.issues[0], role: "monitor", papercuts: [{ kind: "flaky_setup", detail: `The same failure stopped issues ${s.issues.map((n) => `#${n}`).join(", ")}: ${s.sample.slice(0, 200)}`, suggestion: "Fix the cause once (the default branch, a dependency or the worker image); the issues are not at fault" }] });
  }
  return { queued, cycles, systemic, groundwork };
}

/**
 * Follow every waiting chain to the work that holds it up and act on what will not move by itself:
 * - an epic (or an issue that does not exist) cannot be waited for: it is taken out of the waiting issue's list;
 * - a prerequisite that waits for the owner is said so once, on that prerequisite, with the issues behind it;
 * - a blocked prerequisite is marked with the issues it holds up, so the research agent takes it first.
 * Queueing an idle prerequisite is done by queuePrerequisites. Nothing here rejects the waiting issue.
 */
export async function tendGroundwork({ config, repoConfig, state, logger = null, fetchIssue = fetchSingleIssue, numbers = [], comment = commentOnIssue, editBody = editIssueBody, fetchForUpdate = fetchIssueForUpdate }) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const items = (state.listItems?.() || []).filter((it) => it.repo === repoFull);
  const all = new Set(numbers);
  for (const it of items) if (it.stage === "waiting_dependency") for (const d of it.waitingOn || []) all.add(Number(d));
  const issues = new Map();
  for (const n of [...all].filter(Boolean).slice(0, 60)) {
    const found = await Promise.resolve(fetchIssue(repoConfig.owner, repoConfig.name, n)).catch(() => null);
    if (found) issues.set(n, found);
  }
  const plan = groundworkPlan({ items, repoFull, issues, labels: config.labels, parkedLabels: repoConfig.parking?.labels || [] });
  const acted = [];
  for (const a of groundworkActions(plan)) {
    const list = a.holdsUp.map((n) => `#${n}`).join(", ");
    if (a.action === "drop_epic") {
      // Only drop what GitHub positively says is an epic; an issue that could not be read is left for the next pass.
      if (!issues.has(a.issue)) continue;
      for (const it of items.filter((x) => x.stage === "waiting_dependency" && (x.waitingOn || []).map(Number).includes(a.issue))) {
        const rest = (it.waitingOn || []).map(Number).filter((d) => d !== a.issue);
        const current = await Promise.resolve(fetchForUpdate(repoConfig.owner, repoConfig.name, it.issueNumber)).catch(() => null);
        if (current) await Promise.resolve(editBody(repoConfig.owner, repoConfig.name, it.issueNumber, withDependencies(current.body, rest))).catch(() => {});
        state.upsertItem(repoFull, it.issueNumber, rest.length ? { waitingOn: rest } : { waitingOn: [], stage: "queued", reason: "" });
        await comment(repoConfig.owner, repoConfig.name, it.issueNumber, `### No longer waiting for #${a.issue}\n\n#${a.issue} is an epic: a group of issues, not one change that lands. Nothing can wait for it, so it was taken out of this issue's prerequisites${rest.length ? `; it still waits for ${rest.map((n) => `#${n}`).join(", ")}` : " and the issue is back in the queue"}.`).catch(() => {});
      }
      acted.push(a);
    } else if (a.action === "ask_owner") {
      const item = state.getItem(repoFull, a.issue) || {};
      const key = a.holdsUp.join(",");
      if (item.holdsUpAsked === key) continue;
      state.upsertItem(repoFull, a.issue, { repo: repoFull, issueNumber: a.issue, holdsUp: a.holdsUp, holdsUpAsked: key, title: item.title || issues.get(a.issue)?.title || "" });
      await comment(repoConfig.owner, repoConfig.name, a.issue, `### ${a.holdsUp.length} issue${a.holdsUp.length === 1 ? " is" : "s are"} waiting for this one\n\n${list} cannot start until this issue is built, and this issue waits for your decision. Approve it to let the chain move, or remove it from their prerequisites.`).catch(() => {});
      await sendFactoryAlert({ event: "groundwork_needs_owner", title: `#${a.issue} holds up ${a.holdsUp.length} issue(s) and waits for your decision`, detail: list }).catch(() => {});
      acted.push(a);
    } else if (a.action === "research_first") {
      const item = state.getItem(repoFull, a.issue);
      if (item && JSON.stringify(item.holdsUp || []) !== JSON.stringify(a.holdsUp)) state.upsertItem(repoFull, a.issue, { holdsUp: a.holdsUp });
      acted.push(a);
    }
  }
  if (acted.length) logger?.info?.("groundwork_tended", { acted: acted.map((a) => ({ issue: a.issue, action: a.action, holdsUp: a.holdsUp.length })) });
  return { roots: plan.roots.length, waiting: plan.waiting.length, counts: plan.counts, acted };
}

/**
 * Release issues that are blocked by a Gate A failure outside their reach (blocked before the factory could tell, or
 * by an older version): they wait on the one issue that asks for the default branch to be fixed and resume by
 * themselves. Plain code, no model; each block is looked at once.
 */
export async function recoverForeignBlocks({ config, repoConfig, state, logger = null, limit = 4, ensureIssue = ensureMainBrokenIssue, defer = deferForPrerequisites }) {
  if (process.env.FACTORY_GATE_A_REACH === "false" || !config?.runtime?.reposDir) return [];
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const checkoutPath = path.join(config.runtime.reposDir, repoConfig.name);
  const released = [];
  const candidates = (state.listItems?.() || []).filter((it) => it.repo === repoFull && it.stage === "blocked" && !it.prNumber && /^Gate A failed \(/.test(String(it.reason || "")) && it.reachChecked !== String(it.reason).slice(0, 120));
  for (const it of candidates.slice(0, limit)) {
    state.upsertItem(repoFull, it.issueNumber, { reachChecked: String(it.reason).slice(0, 120) });
    const check = (String(it.reason).match(/^Gate A failed \(([^)]+)\)/) || [])[1];
    const verdict = failureBeyondReach({ output: it.reason, changedFiles: it.changedFiles || [], checkoutPath });
    if (!check || !verdict.foreign) continue;
    const fixIssue = await ensureIssue({ config, repoConfig, check, verdict, output: it.reason, foundOn: it.issueNumber }).catch(() => null);
    if (!fixIssue) continue;
    const waitingOn = await defer({ config, repoConfig, issue: { number: it.issueNumber, title: it.title || "", labels: it.labels || [] }, state, reason: `Gate A's ${check} fails in ${verdict.packages.join(", ")}, which this change does not touch and cannot affect. The saved work continues once #${fixIssue} lands.`, existing: [fixIssue], log: logger }).catch(() => []);
    if (waitingOn.length) released.push({ issue: it.issueNumber, waitingOn: fixIssue, packages: verdict.packages });
  }
  if (released.length) logger?.info?.("foreign_blocks_released", { released });
  return released;
}

/**
 * A block the factory itself caused and has since fixed (a hard time limit, a missing CLI). Only the factory's own
 * opening words count: block reasons quote check output, and "timed out" or ": not found" inside a test log is the
 * code's failure, not the factory's.
 */
export function isFixedFactoryCause(reason) {
  const head = String(reason || "").split("```")[0].slice(0, 400);
  return /Every implementer CLI failed|exited with code \d+ \(timed out\)|exit (?:124|143)\b|CLI[^.\n]{0,40}not found|not logged in/i.test(head);
}

/** Back to the queue, keeping what stops a second heal: a reset used to delete the "already healed" mark and the failure counts. */
function resetHealed(state, repoFull, it) {
  state.resetItem(repoFull, it.issueNumber);
  state.upsertItem(repoFull, it.issueNumber, {
    stage: "queued",
    healInspected: true,
    healVersion: 2,
    healedAt: new Date().toISOString(),
    ...(it.failures ? { failures: it.failures } : {}),
    ...(it.title ? { title: it.title } : {}),
  });
}

// Errors that say nothing about the issue: the process is being stopped, or the network blinked.
const NOT_THE_ISSUES_FAULT = /abort|SIGTERM|SIGKILL|shutting down|interrupted|paused by the owner|exit(?:ed with)? (?:code )?(?:137|143)\b|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|rate limit/i;

/**
 * A pipeline that throws (a worktree that cannot be added, a rejected push) leaves the issue in a resumable stage,
 * so every pass picked it first and failed the same way, with no limit. The same error three times
 * (FACTORY_PIPELINE_ERROR_LIMIT) now blocks the issue with that error, where the research agent and the owner see it.
 * @param {{ config: any, repoConfig: any, state: any, issueNumber: number, err: unknown, logger?: any, block?: Function }} input
 */
export async function stopRepeatingPipelineError({ config, repoConfig, state, issueNumber, err, logger = null, block = markBlocked }) {
  const text = err instanceof Error ? err.message : String(err);
  if (NOT_THE_ISSUES_FAULT.test(text)) return { counted: false };
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const seen = recordFailure(state, repoFull, issueNumber, { stage: "pipeline_error", text });
  const limit = Number(process.env.FACTORY_PIPELINE_ERROR_LIMIT) || 3;
  if (seen.repeats < limit) return { counted: true, repeats: seen.repeats, blocked: false };
  logger?.warn?.("pipeline_error_repeating_blocked", { issue: issueNumber, repeats: seen.repeats });
  await block(config, repoConfig, issueNumber, state, `The factory's own pipeline failed ${seen.repeats} times with the same error before any check ran:\n\n> ${text.slice(0, 600)}\n\nThis is a factory problem, not a problem in the change.`);
  return { counted: true, repeats: seen.repeats, blocked: true };
}

/**
 * Work from a pull request the factory closed to rebuild on the latest default branch. It is fetched into the
 * worktree's repository (the worker has no network access to GitHub) and the implementer is told to port it.
 * An item rebuilt before this existed has only the pull request's number: the commit is still on GitHub, so it is
 * given a branch now.
 * @param {{ state: any, repoConfig: any, repoFull: string, issueNumber: number, worktreePath: string, log?: any, keep?: Function, prHead?: Function, run?: Function }} input
 */
export async function previousWorkNote({ state, repoConfig, repoFull, issueNumber, worktreePath, log = null, keep = keepCommitOnBranch, prHead = closedPrHead, run = runCmd }) {
  const item = state.getItem(repoFull, issueNumber) || {};
  let work = item.previousWork;
  if (!work && item.rebuiltFromPr) {
    const sha = await prHead(repoConfig.owner, repoConfig.name, item.rebuiltFromPr).catch(() => "");
    const kept = sha ? await keep(repoConfig.owner, repoConfig.name, archiveBranchName(issueNumber, item.rebuiltFromPr), sha).catch(() => null) : null;
    if (kept) {
      work = { branch: kept.branch, sha: kept.sha, pr: item.rebuiltFromPr };
      state.upsertItem(repoFull, issueNumber, { previousWork: work });
      log?.info?.("previous_work_recovered", { pr: work.pr, branch: work.branch });
    }
  }
  if (!work?.branch) return "";
  const fetched = await run("git", [...gitAuthArgs(), "-C", worktreePath, "fetch", "--quiet", "origin", `+refs/heads/${work.branch}:refs/remotes/origin/${work.branch}`], { timeoutMs: 120_000 }).catch(() => ({ code: 1 }));
  if (fetched.code !== 0) {
    log?.warn?.("previous_work_fetch_failed", { branch: work.branch });
    return "";
  }
  const ref = `origin/${work.branch}`;
  return [
    "## A Finished Implementation Of This Issue Already Exists",
    `PR #${work.pr} implemented this issue and passed the checks and the review. It was closed only because it conflicted with the default branch. Its commits are in this repository as \`${ref}\`.`,
    "Port that work onto this worktree instead of writing it again:",
    `1. Look at it: \`git log --oneline $(git merge-base HEAD ${ref})..${ref}\` and \`git diff $(git merge-base HEAD ${ref}) ${ref} --stat\`.`,
    `2. Apply it: \`git diff $(git merge-base HEAD ${ref}) ${ref} | git apply --3way\`, then resolve the conflicts against the code as it is now (keep what the default branch changed; re-apply this issue's change on top).`,
    "3. Regenerate generated files rather than merging them, then run the checks for the packages you touched.",
    "Change the design only where the default branch made the old approach wrong, and say so in your summary.",
  ].join("\n");
}

/** Head commit of a pull request (still fetchable after it was closed and its branch deleted). */
async function closedPrHead(owner, name, prNumber) {
  const pr = await fetchPrDetails(owner, name, prNumber);
  return String(pr?.headRefOid || "");
}

/**
 * Tell the issue, once, where its work in progress is saved. The checkpoint branch existed already but nothing on
 * the issue pointed at it, so the work could only be found by knowing the naming rule.
 * @param {{ state: any, repoConfig: any, repoFull: string, issueNumber: number, result: any, log?: any, comment?: Function }} input
 */
export async function linkCheckpointOnIssue({ state, repoConfig, repoFull, issueNumber, result, log = null, comment = commentOnIssue }) {
  if (!result?.saved) return false;
  if (!result.pushed) {
    if (process.env.FACTORY_DRY_RUN !== "true") log?.warn?.("checkpoint_not_on_github", { issue: issueNumber, reason: result.blocked || "push failed", local: Boolean(result.local) });
    return false;
  }
  if (state.getItem(repoFull, issueNumber)?.checkpointLinked) return false;
  state.upsertItem(repoFull, issueNumber, { checkpointLinked: true });
  const branch = checkpointRef(issueNumber);
  const base = repoConfig.defaultBranch || "main";
  await comment(
    repoConfig.owner,
    repoConfig.name,
    issueNumber,
    `### Work in progress is saved\n\nThe factory saves this issue's unfinished work on branch [\`${branch}\`](https://github.com/${repoFull}/tree/${branch}) ([compare with \`${base}\`](https://github.com/${repoFull}/compare/${base}...${branch})) and updates it every few minutes while an agent is working. It is restored when the work resumes and removed once a pull request is open.`
  ).catch(() => state.upsertItem(repoFull, issueNumber, { checkpointLinked: false }));
  return true;
}

/** @param {unknown} list */
function normaliseSplitOff(list) {
  return (Array.isArray(list) ? list : [])
    .filter((p) => p && p.title)
    .slice(0, 5)
    .map((p) => ({ title: String(p.title).slice(0, 200), body: String(p.body || "").slice(0, 6000) }));
}

/**
 * A short account of what earlier attempts at this issue ran into, for an implementer that starts without their
 * session. Without it a retry met the same wall with no warning: the record held the failures, the prompt did not.
 * @param {any} item
 */
export function attemptHistoryNote(item) {
  const failures = Array.isArray(item?.failures) ? item.failures : [];
  if (failures.length === 0) return "";
  const lines = [
    "## What Earlier Attempts At This Issue Ran Into",
    `This issue has been attempted before and stopped ${failures.length} time(s). The repeated failures, most frequent first:`,
    failureSummary(item),
  ];
  const rejected = Array.isArray(item?.fixRejections) ? item.fixRejections.slice(-3) : [];
  if (rejected.length) lines.push("Fixes that were not accepted:", ...rejected.map((r) => `- ${String(r).slice(0, 300)}`));
  if (item?.unblock?.rootCause) lines.push(`The research agent's diagnosis: ${String(item.unblock.rootCause).slice(0, 700)}`);
  lines.push("Do not repeat an approach that already failed this way. In your summary, say what you did differently this time.");
  return lines.join("\n");
}

const lastPickWhy = new Map();

/** Everything the epic's issues wait for, through any number of steps (issue numbers; the epic's own are left out). */
export function neededByEpic(epicNumbers, items = []) {
  const byNumber = new Map(items.map((it) => [it.issueNumber, it]));
  const needed = new Set();
  const stack = [...epicNumbers];
  while (stack.length) {
    const n = stack.pop();
    for (const d of (byNumber.get(n)?.waitingOn || []).map(Number).filter(Boolean)) {
      if (needed.has(d)) continue;
      needed.add(d);
      stack.push(d);
    }
  }
  for (const n of epicNumbers) needed.delete(n);
  return needed;
}

/**
 * Issues outside the epic that its issues wait for and that are ready to start: open, queued, not in anyone's
 * hands (blocked, waiting for the owner, in progress, deferred) and not themselves waiting. Most-needed first.
 * @param {{ config: any, repoConfig: any, epicNumbers: Set<number>, items: any[], skip?: Set<number>, fetchIssue?: Function, limit?: number }} input
 */
export async function loadOutsideGroundwork({ config, repoConfig, epicNumbers, items = [], skip = new Set(), fetchIssue = fetchSingleIssue, limit = 8 }) {
  const needed = [...neededByEpic(epicNumbers, items)].filter((n) => !skip.has(n));
  if (needed.length === 0) return [];
  const byNumber = new Map(items.map((it) => [it.issueNumber, it]));
  const L = config.labels;
  const held = (n) => items.filter((it) => it.stage === "waiting_dependency" && (it.waitingOn || []).map(Number).includes(n)).length;
  const out = [];
  for (const n of needed.sort((a, b) => held(b) - held(a) || a - b).slice(0, limit)) {
    const item = byNumber.get(n);
    if (item?.deferred || ["waiting_dependency", "blocked", "needs_owner_approval", "pr_open", "ready_for_review", "merged", "monitoring_deploy", "deployed", "completed"].includes(item?.stage)) continue;
    const found = await Promise.resolve(fetchIssue(repoConfig.owner, repoConfig.name, n)).catch(() => null);
    if (!found || String(found.state || "").toUpperCase() !== "OPEN" || found.hasOpenPr) continue;
    const labels = (found.labels || []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean);
    if (!labels.includes(L.queued) || labels.includes(L.blocked) || labels.includes(L.needsApproval) || labels.includes(L.inProgress) || labels.includes("deferred") || labels.includes("epic")) continue;
    out.push({ ...found, number: n, labels });
  }
  return out;
}
/**
 * Which issue a free slot takes, in this order:
 *  1. started work inside the epic (finish what is started);
 *  2. started work outside the epic that an issue of the epic is waiting for (its groundwork);
 *  3. new work inside the epic;
 *  4. other started work outside the epic, only when the epic has nothing to start.
 *     A strict focus (FACTORY_FOCUS_STRICT=true) stops new work outside the epic, not started work: an issue a
 *     restart interrupted half way is finished (#1092 and #1093 sat idle with every slot free after a restart).
 *     FACTORY_FOCUS_FINISH_STARTED=false leaves started work outside the epic waiting as well.
 * Groundwork the epic waits for that has not been started yet (`groundworkEligible`) goes between 2 and 3.
 * @param {{ interrupted: any[], eligible: any[], groundworkEligible?: any[], epicNumbers: Set<number>, items?: any[], strict?: boolean }} input
 * @returns {{ issue: any | null, resumed: boolean, why: string }}
 */
export function pickNextClaim({ interrupted = [], eligible = [], groundworkEligible = [], epicNumbers = new Set(), items = [], focusStrict = process.env.FACTORY_FOCUS_STRICT === "true", strict = focusStrict && process.env.FACTORY_FOCUS_FINISH_STARTED === "false" }) {
  const inside = interrupted.find((i) => epicNumbers.has(i.number));
  if (inside) return { issue: inside, resumed: true, why: "started work in the focus epic" };
  const needed = neededByEpic(epicNumbers, items);
  const groundwork = interrupted.find((i) => needed.has(i.number));
  if (groundwork) return { issue: groundwork, resumed: true, why: "started work the focus epic is waiting for" };
  if (groundworkEligible[0]) return { issue: groundworkEligible[0], resumed: false, why: "work the focus epic is waiting for" };
  if (eligible[0]) return { issue: eligible[0], resumed: false, why: "next issue in the focus epic" };
  // With a strict focus, "started" means work was done: an issue that was only approved, outside the epic, is new
  // work and waits (#457 was started as "finishing started work" with nothing done on it).
  const byNumber = new Map(items.map((it) => [it.issueNumber, it]));
  const workDone = (i) => {
    const it = byNumber.get(i.number);
    return !it || it.stage !== "approved" || Boolean(it.checkpointSha || it.implCompleted || Number(it.linesChanged) > 0 || it.draftPr || it.rebuiltFromPr || it.previousWork);
  };
  const outside = strict ? null : interrupted.find((i) => !focusStrict || workDone(i)) || null;
  if (outside) return { issue: outside, resumed: true, why: "the focus epic has nothing to start; finishing started work outside it" };
  return { issue: null, resumed: false, why: interrupted.length ? "only work outside the focus epic is left, and the focus is strict" : "nothing to start" };
}

const notStartedSeen = new Map();
/**
 * A queued issue the scheduler passed over, with the reason, written to the issue's event log when the reason
 * changes (not on every pass). "Why has this not started?" then has an answer on the issue itself.
 * @param {{ state: any, repoFull: string, skipped: any[], queuedLabel: string, logger?: any, seen?: Map<string, string> }} input
 */
export function recordNotStarted({ state, repoFull, skipped = [], queuedLabel, logger = null, seen = notStartedSeen }) {
  const recorded = [];
  for (const s of skipped) {
    const n = s?.issue?.number;
    if (!n || !(s.issue.labels || []).includes(queuedLabel)) continue;
    const detail = s.openDeps?.length ? `waits for ${s.openDeps.map((d) => `#${d}`).join(", ")}` : s.conflictingAreas?.length ? `same area as running work: ${s.conflictingAreas.join(", ")}` : "";
    const key = `${repoFull}#${n}`;
    const value = `${s.reason}|${detail}`;
    if (seen.get(key) === value) continue;
    seen.set(key, value);
    if (seen.size > 5000) seen.delete(seen.keys().next().value);
    try {
      state.recordEvent?.(repoFull, n, "not_started", { reason: s.reason, ...(detail ? { detail } : {}) });
    } catch {
      // the event log must never stop a pass
    }
    recorded.push({ issue: n, reason: s.reason });
  }
  if (recorded.length) logger?.info?.("issues_not_started", { repo: repoFull, issues: recorded.slice(0, 30) });
  return recorded;
}

/**
 * The owner's own comments on an issue (not the factory's, not a bot's), newest last, as a section of the issue text.
 * @param {Array<{ author?: string, authorAssociation?: string, createdAt?: string, body?: string }>} comments
 * @param {string[]} [allowedBots]
 */
export function ownerNotesBlock(comments = [], allowedBots = []) {
  const own = (comments || [])
    .filter((c) => isTrustedAuthor({ login: c.author, association: c.authorAssociation }, allowedBots))
    .map((c) => ({ at: c.createdAt, text: ownersOwnText(c) }))
    .filter((c) => c.text.length >= 20)
    .slice(-6);
  if (own.length === 0) return "";
  const text = own.map((c) => `**${String(c.at || "").slice(0, 16).replace("T", " ")} UTC:**\n${sanitizeUntrustedText(c.text).slice(0, 2500)}`).join("\n\n---\n\n");
  return `## Decisions And Instructions From The Owner (posted on this issue; they override the text above where they differ)\n\n${text}`.slice(0, 9000);
}

const RESUME_AFTER_INTERRUPT =
  "The factory restarted while you were working, so your run was cut off; this is the same session continuing. First run `git status` and `git diff` to see which of your edits are in the worktree (the last few may be missing), then carry on with the task from where you stopped, without redoing finished steps. Every instruction from the original task still applies, including the required final answer format.";

/**
 * The implementer session a dead process left behind, if it is recent enough to continue (FACTORY_RESUME_SESSION_HOURS,
 * default 24). A cold restart re-read the repository and knew nothing of the partial work.
 * @param {any} item
 * @param {number} [now]
 */
export function interruptedImplementerSession(item, now = Date.now()) {
  const s = item?.implSession;
  if (!s?.id || s.driver !== "claude" || item?.implCompleted) return null;
  if (process.env.FACTORY_RESUME_INTERRUPTED_SESSION === "false") return null;
  const hours = Number(process.env.FACTORY_RESUME_SESSION_HOURS) || 24;
  const at = Date.parse(s.at || "");
  if (!Number.isFinite(at) || now - at > hours * 3_600_000) return null;
  return { id: String(s.id), at: s.at };
}

const DEPENDENCY_PHRASE =/\b(requires?|depends? on|blocked (?:on|by)|prerequisite|needs? #|not (?:yet )?(?:implemented|merged|on (?:origin\/)?main|in (?:origin\/)?main)|cannot be implemented|does not exist (?:yet|on main))\b/i;

/**
 * Self-heal blocked issues: ones blocked only because other open issues have not landed become
 * waiting-on-dependency issues, and ones blocked with the prompt's placeholder text (a factory bug,
 * not a real reason) go back in the queue. At most `limit` per pass; each item is inspected once.
 */
export async function healBlockedIssues({ config, repoConfig, state, logger = null, limit = 10, issueStates = fetchIssueStates }) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const candidates = (state.listItems?.() || [])
    .filter((it) => it.repo === repoFull && it.stage === "blocked" && !it.prNumber && (it.healVersion || 0) < 2)
    .slice(0, limit);
  const healed = [];
  for (const it of candidates) {
    state.upsertItem(repoFull, it.issueNumber, { healInspected: true, healVersion: 2 });
    const reason = String(it.reason || "");
    if (isFixedFactoryCause(reason)) {
      await editIssueLabels(repoConfig.owner, repoConfig.name, it.issueNumber, { add: [config.labels.queued], remove: [config.labels.blocked] }).catch(() => {});
      await commentOnIssue(repoConfig.owner, repoConfig.name, it.issueNumber, "### Back in the queue\n\nThis issue was blocked by a factory limit that has since been fixed (a hard time limit or a missing CLI). Retrying it; any saved progress is restored.").catch(() => {});
      resetHealed(state, repoFull, it);
      healed.push({ issue: it.issueNumber, action: "requeued_fixed_cause" });
      continue;
    }
    if (/^\s*One concise paragraph describing/.test(reason)) {
      await editIssueLabels(repoConfig.owner, repoConfig.name, it.issueNumber, { add: [config.labels.queued], remove: [config.labels.blocked] }).catch(() => {});
      await commentOnIssue(repoConfig.owner, repoConfig.name, it.issueNumber, "### Back in the queue\n\nThis issue was blocked with placeholder text instead of a real reason (a factory bug, now fixed). Retrying it.").catch(() => {});
      resetHealed(state, repoFull, it);
      healed.push({ issue: it.issueNumber, action: "requeued" });
      continue;
    }
    if (!DEPENDENCY_PHRASE.test(reason)) continue;
    const refs = [...new Set([...reason.matchAll(/#(\d+)\b/g)].map((m) => Number(m[1])).filter((n) => n !== it.issueNumber))].slice(0, 6);
    if (refs.length === 0) continue;
    const states = await issueStates(repoConfig.owner, repoConfig.name, refs).catch(() => new Map());
    const open = refs.filter((n) => (states.get ? states.get(n) : states[n]) === "OPEN");
    if (open.length === 0) continue;
    await deferForPrerequisites({
      config,
      repoConfig,
      issue: { number: it.issueNumber, title: it.title || "", labels: it.labels || [] },
      state,
      reason: reason.replace(/^### Factory Blocked\s*/i, ""),
      existing: open,
      log: logger,
    });
    healed.push({ issue: it.issueNumber, action: "waiting_dependency", waitingOn: open });
  }
  if (healed.length) logger?.info?.("blocked_issues_healed", { repo: repoFull, healed });
  return healed;
}

/**
 * A prerequisite counts as done once it is deployed, not just merged: an issue merged by the factory whose
 * deploy is still running (merged / monitoring_deploy) keeps its dependents waiting, so they are built and
 * deployed after it.
 */
export function applyPendingDeploys(issueStates, state, repoFull) {
  const pending = new Set(
    (state?.listItems?.() || []).filter((it) => it.repo === repoFull && ["merged", "monitoring_deploy"].includes(it.stage)).map((it) => it.issueNumber)
  );
  for (const n of pending) if (issueStates.get(n) === "CLOSED") issueStates.set(n, "OPEN");
  return issueStates;
}

/** The end of an agent's output as a readable Markdown quote: starts at a sentence or line, never mid-word. */
export function quoteAgentTail(text, max = 800) {
  const raw = String(text || "").trim();
  if (!raw) return "";
  let tail = raw.slice(-max);
  if (raw.length > max) {
    const cut = tail.search(/(?<=[.!?])\s+|\n/);
    if (cut >= 0 && cut < tail.length - 40) tail = tail.slice(cut).trim();
  }
  const lines = tail.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").split("\n");
  return `\n\nLast output:\n${lines.map((l) => `> ${l}`).join("\n")}`;
}

const INFRA_FAILURE = /command not found|exec: [\w-]+: not found|\bENOENT\b|not logged in|login required|please (?:log ?in|sign in)|unauthori[sz]ed|authentication failed|cannot connect to the docker daemon|docker: error|no space left on device|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i;

/** A failure caused by the factory's environment rather than by the issue. */
export function isInfraFailure(res) {
  if (res?.rateLimited) return true;
  // stdout is the agent's final answer once it has written one: prose about the task ("returns 401 unauthorized",
  // "gh is not logged in"). Only a run that produced almost nothing has its stdout read as an error message.
  const out = String(res?.stdout || "");
  return INFRA_FAILURE.test(`${String(res?.stderr || "").slice(-4000)}\n${out.length < 600 ? out : ""}`);
}

function infraSummary(res) {
  if (res?.rateLimited) return "every CLI is rate-limited";
  const text = `${res?.stderr || ""}\n${res?.stdout || ""}`;
  return (INFRA_FAILURE.exec(text)?.[0] || `exit ${res?.code}`).slice(0, 120);
}

/**
 * Issues marked in progress with no running pipeline and no activity for 2 hours were left behind by a crash
 * or restart: put them back in the queue (saved progress is restored when they run again).
 */
export async function releaseStaleClaims({ config, repoConfig, state, logger = null, livePipelines = null, now = Date.now(), staleMs = 2 * 3_600_000, uptimeSec = process.uptime(), fetchLabelled = fetchOpenIssuesByLabel }) {
  if (uptimeSec < 900) return [];
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const live = new Set((livePipelines ?? getLiveAgentsSnapshot().pipelines ?? []).filter((p) => p.repo === repoFull).map((p) => p.issueNumber));
  const labelled = await fetchLabelled(repoConfig.owner, repoConfig.name, config.labels.inProgress).catch(() => []);
  const released = [];
  for (const iss of labelled) {
    if (live.has(iss.number)) continue;
    const it = state.getItem(repoFull, iss.number);
    if (it && ["pr_open", "ready_for_review", "merged", "monitoring_deploy"].includes(it.stage)) continue;
    const last = Math.max(Date.parse(it?.updatedAt || "") || 0, Date.parse(iss.updatedAt || "") || 0);
    if (now - last < staleMs) continue;
    await editIssueLabels(repoConfig.owner, repoConfig.name, iss.number, { add: [config.labels.queued], remove: [config.labels.inProgress] }).catch(() => {});
    await commentOnIssue(repoConfig.owner, repoConfig.name, iss.number, "### Back in the queue\n\nThe previous run stopped without finishing (no activity for 2 hours). Picking it up again; any saved progress is restored.").catch(() => {});
    if (it) state.upsertItem(repoFull, iss.number, { stage: "queued", reason: "Interrupted run; back in the queue" });
    released.push(iss.number);
  }
  if (released.length) logger?.info?.("stale_claims_released", { repo: repoFull, released });
  return released;
}

/** What this PR has proven, as a checklist reviewers can trust at a glance (details follow in the sections below). */
export function formatEvidence(gateA, gateB) {
  const results = gateA?.results || [];
  const lines = results.filter((r) => r.passed).map((r) => {
    const flake = r.name === "affected-test" ? String(r.output || "").match(/Changed tests passed (\d+)\/(\d+) runs/) : null;
    return `- [x] ${r.name}${flake ? ` (changed tests passed ${flake[1]}/${flake[2]} runs)` : ""}`;
  });
  const failed = results.filter((r) => !r.passed).map((r) => `- [ ] ${r.name}`);
  const v = gateB?.verdict;
  if (v) {
    const met = (v.criteria || []).filter((c) => c.met || c.passed).length;
    lines.push(`- [${v.passed ? "x" : " "}] independent review (Gate B)${v.criteria?.length ? `: ${met}/${v.criteria.length} criteria met` : ""}`);
  }
  lines.push("- [x] secret and supply-chain scan of the diff");
  return ["### Evidence", ...lines, ...failed].join("\n");
}
