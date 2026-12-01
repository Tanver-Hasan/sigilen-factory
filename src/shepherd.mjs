import { deleteCheckpoint, restoreCheckpoint, saveCheckpoint } from "./checkpoint.mjs";
import { continuationNote, prFixBudget, prFixKey, recordPrFixRun, wipRecord } from "./pr-fix-memory.mjs";
import { isPaused } from "./pause.mjs";
import { writeJsonAtomic } from "./atomic-file.mjs";
import { failureContext } from "./failure-context.mjs";
import { durableReady } from "./durable-flag.mjs";
import { failureSummary, recordFailure, shouldStop } from "./fingerprints.mjs";
import fs from "node:fs";
import { finishIssuePipeline } from "./drivers/stream-tracker.mjs";
import { runCmdOrThrow } from "./exec.mjs";
import { currentMainSha, reproduceOnMain } from "./main-worktree.mjs";
import { runDuePostDeployChecks } from "./post-deploy-checks.mjs";
import { postBugbotStatus, projectRules } from "./project-rules.mjs";
import path from "node:path";
import { sendFactoryAlert } from "./alerts.mjs";
import { renderPrompt } from "./config.mjs";
import { assessDevinReview, devinReviewerLogins, normalizeDevinReviewComments, isAdvisoryThread } from "./devin-review.mjs";
import { applyPostMergeSignals, setOutcome, updateAttempt } from "./evals.mjs";
import { isTrustedAuthor, sanitizeUntrustedText } from "./untrusted-text.mjs";
import { invokeAgent } from "./drivers/index.mjs";
import { syncPipelinesWithTrackedItems, updateIssuePipeline } from "./drivers/stream-tracker.mjs";
import { runCmd } from "./exec.mjs";
import { extractFailureSummary, extractFinalJson, runGateA, runGateB } from "./gates.mjs";
import { runInSandbox } from "./drivers/sandbox.mjs";
import { LessonsAndEvalsStore } from "./lessons.mjs";
import {
  closePullRequest,
  fetchIssueComments,
  ownersOwnText,
  archiveBranchName,
  keepCommitOnBranch,
  commentOnIssue,
  closeIssue,
  fetchOpenIssues,
  rerunFailedRuns,
  fetchIssueStates,
  setCommitStatus,
  createIssue,
  disablePrAutoMerge,
  dispatchWorkflow,
  editIssueLabels,
  enablePrAutoMerge,
  fetchFailedRunLogs,
  fetchPrDetails,
  fetchRecentDeployRuns,
  fetchRunFailedLogsById,
  listRecentlyMergedPrs,
  listOpenFactoryPrs,
  mergePullRequest,
  postPullRequestReview,
  replyToReviewThread,
  rerunFailedWorkflow,
  resolveReviewThread,
  updatePrBranch,
  fetchCiTiming,
} from "./github.mjs";
import { runMaintainCheck } from "./maintain.mjs";
import { effectiveMergePolicy, evaluateMergePolicy } from "./policy.mjs";
import { tryResolveThreatModelConflict } from "./threat-model-merge.mjs";
import {
  checkoutPrBranch,
  commitAndPush,
  createIssueWorktree,
  ensureWorkerOwnership,
  getDiffSummary,
  gitAuthArgs,
  removeIssueWorktree,
} from "./worktree.mjs";

export function parseIssueNumberFromPr(branch, title = "") {
  // "factory/issue-1092-..." or "fix/1092-..."; never the year of a date ("docs/threat-model-refresh-2026-11-30"
  // was read as issue #2026, and PR Pilot ran a fixer on that pull request).
  const b = String(branch || "");
  const branchMatch = b.match(/issue-(\d+)(?:$|-)/) || b.match(/\/(\d+)(?:$|-(?!\d{2}-\d{2}(?:$|\D)))/);
  if (branchMatch) return Number.parseInt(branchMatch[1], 10);
  const titleMatch = String(title || "").match(/#(\d+)/);
  return titleMatch ? Number.parseInt(titleMatch[1], 10) : null;
}

/**
 * Current files and size of a PR from `fetchPrDetails`, falling back to the stored snapshot
 * when GitHub returned no file list. `fileListTruncated` flags PRs with more files than listed.
 */
export function livePrChangeSet(pr, saved = null) {
  const liveFiles = (pr?.files?.nodes ?? []).map((f) => f?.path).filter(Boolean);
  const hasLiveSize = Number.isInteger(pr?.additions) && Number.isInteger(pr?.deletions);
  return {
    changedFiles: liveFiles.length > 0 ? liveFiles : (saved?.changedFiles ?? []),
    linesChanged: hasLiveSize ? pr.additions + pr.deletions : (saved?.linesChanged ?? 0),
    fileListTruncated: liveFiles.length > 0 && Number.isInteger(pr?.changedFiles) && pr.changedFiles > liveFiles.length,
  };
}

/**
 * Whether a "stopped: the same failure keeps coming back" mark still applies to a pull request as it is now.
 * It is lifted when there is nothing left to fix, when the failures that caused it were CI failures and CI no longer
 * fails, or when the pull request differs from the one the stop was recorded against (new commit, CI result,
 * mergeability or review items). While CI is running or GitHub has not computed mergeability, nothing is decided.
 * @param {{ saved: any, head?: string, ciState?: string, mergeable?: string, feedback?: number }} input
 */
export function stopVerdict({ saved, head = "", ciState = "", mergeable = "", feedback = 0 }) {
  if (ciState === "PENDING" || mergeable === "UNKNOWN" || !mergeable) return { lift: false, situation: null };
  const situation = `${head}|${ciState}|${mergeable}|${feedback}`;
  if (ciState !== "FAILURE" && feedback === 0 && mergeable !== "CONFLICTING") return { lift: true, why: "its checks pass and nothing is left to fix", situation };
  const causes = (saved?.failures || []).filter((f) => f.stage === "pr_pilot").map((f) => String(f.check || ""));
  if (causes.length > 0 && causes.every((c) => c.startsWith("ci_")) && ciState !== "FAILURE") {
    return { lift: true, why: "it was stopped for a CI failure and CI no longer fails", situation };
  }
  if (saved?.stopSituation && saved.stopSituation !== situation) {
    return { lift: true, why: "the pull request has changed since the stop (a new commit, CI result, conflict state or review item)", situation };
  }
  return { lift: false, situation };
}

/**
 * What a `git merge` of the default branch into a pull request's branch told us.
 * @param {{ code: number, conflictedFiles: string[] }} input
 * @returns {"clean" | "conflict" | "failed"}
 */
/**
 * Decisions the owner wrote on the issue after its pull request was opened. The implementer read the issue's comments
 * when it started; nothing read them again, so a decision posted later ("pull request 1436 adapts to this before it
 * merges") reached no agent and the pull request could merge without it. They are treated like review comments: the
 * pull request is not merged until a fixer has addressed them.
 * @param {{ comments?: Array<{ author?: string, authorAssociation?: string, createdAt?: string, body?: string }>, since?: string, addressed?: string[], allowedBots?: string[] }} input
 */
/**
 * Is this pull request waiting for the owner's answer to a question a fixer asked, with nothing new to work on?
 * It is not while CI fails or the branch conflicts (those are fixed without the answer), once the owner answered on
 * the issue after the question, or once the owner acted on it in Needs you (which moves the issue out of
 * needs_owner_approval).
 * @param {{ saved: any, ownerAnswers?: Array<{ createdAt?: string }>, ciState?: string, mergeable?: string }} input
 */
export function waitingForOwnerAnswer({ saved, ownerAnswers = [], ciState = "", mergeable = "" }) {
  if (saved?.stage !== "needs_owner_approval" || !saved?.decisionAsked?.at || saved?.retriedByOwner) return false;
  if (ciState === "FAILURE" || mergeable === "CONFLICTING") return false;
  const askedAt = Date.parse(saved.decisionAsked.at) || 0;
  return !ownerAnswers.some((c) => (Date.parse(c?.createdAt || "") || 0) > askedAt);
}

export function ownerDecisionComments({ comments = [], since = "", addressed = [], allowedBots = [] }) {
  const done = new Set(addressed || []);
  const sinceMs = Date.parse(since || "") || 0;
  const out = [];
  for (const c of comments) {
    const at = Date.parse(c?.createdAt || "");
    if (!Number.isFinite(at) || at <= sinceMs) continue;
    if (!isTrustedAuthor({ login: c.author, association: c.authorAssociation }, allowedBots)) continue;
    const body = ownersOwnText(c);
    if (body.length < 20) continue;
    const id = `owner-issue-comment:${c.createdAt}`;
    if (done.has(id)) continue;
    out.push({ id, kind: "owner_decision_on_issue", author: c.author, createdAt: c.createdAt, body: sanitizeUntrustedText(body).slice(0, 4000) });
  }
  return out;
}

/**
 * Everything that differs from HEAD outside the given files, as text: used to tell whether an agent that was asked to
 * resolve conflicts changed anything else. Null when git could not say.
 * @param {string} worktreePath
 * @param {string[]} files
 */
export async function changesOutside(worktreePath, files = []) {
  const exclude = files.map((f) => `:(exclude)${f}`);
  const stat = await runCmd("git", ["diff", "HEAD", "--numstat", "--", ".", ...exclude], { cwd: worktreePath, timeoutMs: 60_000 });
  const untracked = await runCmd("git", ["ls-files", "--others", "--exclude-standard", "--", ".", ...exclude], { cwd: worktreePath, timeoutMs: 60_000 });
  if (stat.code !== 0 || untracked.code !== 0) return null;
  return `${stat.stdout}\n--\n${untracked.stdout}`;
}

/** Is a conflict marker left in any of these files? */
export async function hasConflictMarkers(worktreePath, files = []) {
  for (const f of files) {
    let text = "";
    try {
      text = fs.readFileSync(path.join(worktreePath, f), "utf8");
    } catch {
      continue; // deleted by the resolution
    }
    if (/^(<{7}|>{7}) /m.test(text) || /^={7}$/m.test(text)) return true;
  }
  return false;
}

/**
 * Split conflicted files into generated ones (which have a generator command in the repository's settings) and the rest.
 * @param {string[]} conflictedFiles
 * @param {Array<{ path?: string, command?: string, cmd?: string } | string>} generatedFiles
 */
export function takeGeneratedFromMain(conflictedFiles = [], generatedFiles = []) {
  const known = new Set(generatedFiles.map((g) => (typeof g === "string" ? "" : g?.command || g?.cmd ? g.path : "")).filter(Boolean));
  return { taken: conflictedFiles.filter((f) => known.has(f)), rest: conflictedFiles.filter((f) => !known.has(f)) };
}

export function classifyMerge({ code, conflictedFiles = [] }) {
  if (conflictedFiles.length > 0) return "conflict";
  return code === 0 ? "clean" : "failed";
}

export function summarizeCiRollup(pr, requiredChecks = []) {
  const lastCommit = pr?.commits?.nodes?.[0]?.commit;
  const rollup = lastCommit?.statusCheckRollup;
  if (!rollup) {
    return { state: "PENDING", failedChecks: [] };
  }

  const contexts = rollup.contexts?.nodes ?? [];
  const failedChecks = [];
  let anyPending = false;

  const IGNORED_PROBE_CHECKS = [/^check free hosted runner$/i];
  const isIgnoredProbe = (name) => IGNORED_PROBE_CHECKS.some((re) => re.test(String(name || "")));

  for (const ctx of contexts) {
    const checkName = "name" in ctx ? ctx.name : ctx.context;
    if (isIgnoredProbe(checkName)) continue;
    if ("conclusion" in ctx) {
      if (ctx.status !== "COMPLETED") {
        anyPending = true;
      } else if (!["SUCCESS", "NEUTRAL", "SKIPPED"].includes(ctx.conclusion)) {
        failedChecks.push(`${ctx.name}: ${ctx.conclusion}`);
      }
    } else if ("state" in ctx) {
      if (ctx.state === "PENDING") anyPending = true;
      else if (ctx.state !== "SUCCESS") failedChecks.push(`${ctx.context}: ${ctx.state}`);
    }
  }

  for (const req of requiredChecks) {
    // Only a check run (attributed to the GitHub App that created it) satisfies a required check;
    // any token with commit-status write access could post a fake status under the same name.
    const present = contexts.some((c) => "conclusion" in c && c.name === req);
    if (!present) anyPending = true;
  }

  if (failedChecks.length > 0) return { state: "FAILURE", failedChecks };
  if (anyPending || rollup.state === "PENDING" || rollup.state === "EXPECTED") {
    return { state: "PENDING", failedChecks: [] };
  }
  const hasAnyRealCheck = contexts.some((c) => !isIgnoredProbe("name" in c ? c.name : c.context));
  return { state: hasAnyRealCheck || rollup.state === "SUCCESS" ? "SUCCESS" : "FAILURE", failedChecks };
}

/**
 * Classify a failed post-merge deploy workflow from its runner logs:
 *  - "auth_or_quota": subscription/billing/quota/token error -> pause & alert owner (never burn agent tokens)
 *  - "transient": Cloudflare 5xx/timeout/runner disconnect -> auto-rerun failed jobs once
 *  - "code_or_config": bundle/wrangler/D1/migration/code failure -> auto-open P0 remediation issue with logs
 */
export function classifyDeployFailure(logText = "") {
  const text = String(logText || "");
  const authOrQuotaPatterns = [
    /CLOUDFLARE_API_TOKEN/i,
    /authentication\s+error/i,
    /invalid\s+(?:api\s+)?token/i,
    /unauthorized|forbidden|\b401\b|\b403\b/i,
    /subscription|billing|plan\s+limit|account\s+limit|quota\s+exceeded|workers[_ ]limit|usage\s+limit/i,
    /insufficient\s+permissions/i,
  ];
  if (authOrQuotaPatterns.some((re) => re.test(text))) {
    return { category: "auth_or_quota", reason: "Subscription, billing quota, or Cloudflare auth error" };
  }

  const transientPatterns = [
    /\b502\b|\b503\b|\b504\b|\b522\b|\b524\b/,
    /ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i,
    /runner has received a shutdown signal/i,
    /temporarily unavailable|fetch failed|network timeout/i,
  ];
  if (transientPatterns.some((re) => re.test(text))) {
    return { category: "transient", reason: "Transient Cloudflare edge, network, or runner error" };
  }

  return { category: "code_or_config", reason: "Code, bundle size, wrangler config, or migration error" };
}

/** Items whose deploy still has to be looked at: merged, or left in the canary stage by a process that died. */
export function isAwaitingDeployCheck(item) {
  return item?.stage === "merged" || item?.stage === "monitoring_deploy";
}

export function evaluateDeployStatus({ mergedAt, deployRuns = [], nowMs = Date.now() }) {
  const mergedMs = mergedAt ? Date.parse(mergedAt) : 0;
  const relevant = deployRuns.filter((r) => {
    const createdMs = Date.parse(r.createdAt || "");
    return Number.isFinite(createdMs) && createdMs >= mergedMs - 30_000;
  });

  if (relevant.length === 0) {
    // Give GitHub Actions up to 3 minutes to enqueue deploy workflows after merge
    if (mergedMs && nowMs - mergedMs < 3 * 60 * 1000) {
      return { status: "pending", runs: [], failedRuns: [] };
    }
    // Never claim a deploy that was not seen. The repo deploys, but nothing ran for this merge
    // (path filters, disabled workflow, stuck queue): keep waiting until the shepherd's timeout.
    if (deployRuns.length > 0) return { status: "pending", runs: [], failedRuns: [] };
    // The repo has no deploy workflow at all.
    return { status: "no_workflow", runs: [], failedRuns: [] };
  }

  const failedRuns = relevant.filter(
    (r) => r.status === "completed" && !["success", "neutral", "skipped"].includes(String(r.conclusion))
  );
  if (failedRuns.length > 0) {
    return { status: "failed", runs: relevant, failedRuns };
  }

  const anyPending = relevant.some((r) => r.status !== "completed");
  if (anyPending) {
    return { status: "pending", runs: relevant, failedRuns: [] };
  }

  return { status: "verified", runs: relevant, failedRuns: [] };
}

async function runDevinPullRequestReview({ config, repoConfig, state, logger, pr, issueNumber, saved }) {
  // Prefer GitHub's Devin Review status (assessDevinReview) when the CLI is rate-limited or logged out.
  // Returning ok:false here used to pin pending forever even when app.devin.ai already reported SUCCESS.
  if (state?.data?.driverHealth?.devin?.status !== "healthy") {
    logger?.info("devin_review_skipped", { pr: pr.number, reason: "devin_not_healthy" });
    return { ok: false, rateLimited: false, comments: [], skipped: true };
  }

  let wt = null;
  try {
    wt = await createIssueWorktree({
      reposDir: config.runtime.reposDir,
      worktreesDir: config.runtime.worktreesDir,
      repoConfig,
      issueNumber,
      title: saved?.title || `pr-${pr.number}`,
    });
    await checkoutPrBranch(wt.worktreePath, pr.headRefName);
    const diff = await getDiffSummary(wt.worktreePath, repoConfig.defaultBranch || "main");
    const prompt = renderPrompt("devin-review", {
      ISSUE_NUMBER: issueNumber,
      ISSUE_TITLE: saved?.title || "",
      PR_NUMBER: pr.number,
      DIFF: diff.diff || "(empty diff)",
    });
    const res = await invokeAgent({
      config: {
        ...config,
        runtime: {
          ...config.runtime,
          verifierDriver: "devin",
          verifierFailover: "",
        },
      },
      state,
      logger,
      role: "verifier",
      tier: "standard",
      prompt,
      worktreePath: wt.worktreePath,
      baseRepoPath: wt.basePath,
      readOnly: true,
    });
    if (res.rateLimited) return { ok: false, rateLimited: true, comments: [] };
    if (!res.ok) return { ok: false, rateLimited: false, comments: [] };
    const parsed = extractFinalJson(res.stdout);
    if (!parsed || !Array.isArray(parsed.comments)) {
      logger?.warn("devin_review_unparsed", { pr: pr.number });
      return { ok: false, rateLimited: false, comments: [] };
    }
    return { ok: true, rateLimited: false, comments: normalizeDevinReviewComments(parsed.comments) };
  } catch (err) {
    logger?.warn("devin_review_failed", {
      pr: pr.number,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, rateLimited: false, comments: [] };
  } finally {
    if (wt) await removeIssueWorktree(wt.basePath, wt.worktreePath);
  }
}

const IGNORED_PR_COMMENT_AUTHORS = new Set([
  "cloudflare-workers-and-pages",
  "cloudflare-workers-and-pages[bot]",
  "vercel",
  "vercel[bot]",
  "netlify",
  "netlify[bot]",
  "codecov",
  "codecov[bot]",
  "github-actions",
  "github-actions[bot]",
]);

const IGNORED_PR_COMMENT_MARKERS = [
  /<!--\s*factory-shepherd:/i,
  /^###\s*Factory\s+(Blocked|Auto-Closed|PR|Review)/i,
  /<!--\s*BUGBOT_REVIEW\s*-->/i,
  /^Cursor Bugbot has reviewed your changes/i,
  /Devin Review has reviewed/i,
  // Cursor's rollout/change-monitor status notice ("Rollout plan could not be created"): a deployment status, not
  // review feedback. Counted as an actionable comment, it held PR #1347 with nothing for a fixer to do.
  /<!--\s*cursor:sticky:change-monitor-plan\s*-->/i,
  /cursor\.com\/automations\/rollouts/i,
];

const REVIEWER_NAMES = { bugbot: "Cursor Bugbot", devin: "Devin Review", copilot: "Copilot", coderabbit: "CodeRabbit", other_bot: "A review bot", human: "A reviewer", unknown: "A reviewer" };
/** Which reviewer raised a finding, from its login: what each one costs can only be counted when this is kept. */
export function reviewerKind(login) {
  const l = String(login || "").toLowerCase();
  if (!l || l === "reviewer") return "unknown";
  if (/cursor|bugbot/.test(l)) return "bugbot";
  if (/devin/.test(l)) return "devin";
  if (/copilot/.test(l)) return "copilot";
  if (/coderabbit/.test(l)) return "coderabbit";
  return /\[bot\]$|-bot$/.test(l) ? "other_bot" : "human";
}

/** One review finding as a lesson: who raised it, where, and its first meaningful line (headings and badges dropped). */
export function reviewLesson({ login, path: file = "", body = "" }) {
  const line = String(body || "")
    .split(/\r?\n/)
    .map((l) => l.replace(/<[^>]+>/g, "").replace(/^[#>*\s-]+/, "").replace(/\*\*/g, "").trim())
    .find((l) => l.length > 15);
  if (!line) return "";
  return `${REVIEWER_NAMES[reviewerKind(login)]} finding${file ? ` in ${file}` : ""}: ${line}`;
}

/**
 * Collect all unresolved PR feedback from ANY provider (Cursor Bugbot, Devin Review,
 * Copilot, CodeRabbit, human reviewers):
 *  - Inline review threads (`pr.reviewThreads`) that are unresolved and not outdated
 *  - Non-inline `CHANGES_REQUESTED` review bodies (`pr.reviews`) not yet addressed
 *  - Substantive top-level PR comments (`pr.comments`) not yet addressed
 * Only trusted authors (owners, members, collaborators, allowlisted review bots) can steer the
 * fixer, and hidden text is stripped. An absent `authorAssociation` (a caller that did not request
 * the field) counts as trusted.
 */
export function collectActionablePrFeedback(pr, addressedFeedbackIds = [], { allowedBots = [] } = {}) {
  const addressed = new Set(Array.isArray(addressedFeedbackIds) ? addressedFeedbackIds : []);
  const trusted = (node) =>
    node?.authorAssociation === undefined ||
    isTrustedAuthor({ login: node?.author?.login, association: node.authorAssociation }, allowedBots);

  const open = (pr?.reviewThreads?.nodes ?? []).filter((t) => !t.isResolved && !t.isOutdated && trusted(t.comments?.nodes?.[0]));
  const advisoryThreads = open.filter((t) => isAdvisoryThread(t));
  const unresolvedThreads = open
    .filter((t) => !isAdvisoryThread(t))
    .map((t) => ({
      ...t,
      comments: {
        nodes: (t.comments?.nodes ?? [])
          .filter(trusted)
          .map((c) => ({ ...c, body: sanitizeUntrustedText(c.body) })),
      },
    }));

  const actionableComments = [];

  for (const rev of pr?.reviews?.nodes ?? []) {
    const id = rev?.id;
    const raw = String(rev?.body || "").trim();
    const body = sanitizeUntrustedText(raw).trim();
    if (!id || addressed.has(id) || !trusted(rev)) continue;
    if (String(rev?.state || "").toUpperCase() !== "CHANGES_REQUESTED") continue;
    if (body.length < 15) continue;
    if (IGNORED_PR_COMMENT_MARKERS.some((re) => re.test(raw))) continue;
    actionableComments.push({
      id,
      kind: "review_body",
      author: rev?.author?.login || "reviewer",
      body,
      createdAt: rev?.submittedAt || null,
    });
  }

  for (const c of pr?.comments?.nodes ?? []) {
    const id = c?.id;
    const raw = String(c?.body || "").trim();
    const body = sanitizeUntrustedText(raw).trim();
    const author = String(c?.author?.login || "").trim();
    if (!id || addressed.has(id) || !trusted(c)) continue;
    if (IGNORED_PR_COMMENT_AUTHORS.has(author.toLowerCase())) continue;
    if (body.length < 20) continue;
    if (IGNORED_PR_COMMENT_MARKERS.some((re) => re.test(raw))) continue;
    actionableComments.push({
      id,
      kind: "pr_comment",
      author: author || "reviewer",
      body,
      createdAt: c?.createdAt || null,
    });
  }

  return { unresolvedThreads, actionableComments, advisoryThreads };
}

/**
 * Inspect all open factory PRs for a repo:
 *  - If CI failed -> fix in worktree, re-run Gate A, push.
 *  - If Devin Review / Cursor / human left unresolved threads or PR comments -> address & resolve.
 *  - Require a Devin review of this commit with no comments before merge.
 *  - If green + 0 unresolved feedback + Devin clear -> auto-merge (low risk) OR park at factory:ready-for-review.
 */
const inFlightPrPilotKeys = new Set();

export async function shepherdOpenPrs({ config, repoConfig, state, logger, onlyPrs = null }) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const lessonsStore = config?.runtime?.stateFile
    ? new LessonsAndEvalsStore(path.join(path.dirname(config.runtime.stateFile), "lessons.json"))
    : null;
  let openPrs = isPaused(config?.runtime?.stateFile) ? [] : await listOpenFactoryPrs(repoConfig.owner, repoConfig.name);
  // A durable PR Pilot run owns its PR: it calls this for that PR only (onlyPrs), and the regular pass skips it.
  if (onlyPrs) openPrs = openPrs.filter((p) => onlyPrs.has(p.number));
  else if (durableReady()) {
    const owned = new Set((state.listItems?.() || []).filter((it) => it.durablePrPilot && it.prNumber).map((it) => it.prNumber));
    openPrs = openPrs.filter((p) => !owned.has(p.number));
  }
  const outcomes = [];
  // Remember why fix attempts were rejected, so the "blocked" comment can say so.
  const REJECTED = { shepherd_gate_a_failed: "Gate A failed on the fix", shepherd_gate_b_failed: "Gate B rejected the fix", ci_fix_still_failing: "the failing CI test still failed after the fix", ci_unreproducible: "the CI failure could not be reproduced" };
  const pushOutcome = outcomes.push.bind(outcomes);
  outcomes.push = (...items) => {
    for (const o of items) {
      // What PR Pilot decided for a pull request, recorded when it changes. A pass that only said "stopped" or
      // "waiting" used to leave no trace at all, so a pull request could sit for hours with nothing to read.
      if (o?.issue && o?.action) {
        const cur = state.getItem(repoFull, o.issue);
        if (cur && cur.lastPilotAction !== o.action) {
          state.upsertItem(repoFull, o.issue, { lastPilotAction: o.action, lastPilotAt: new Date().toISOString() });
          logger.info("pr_pilot_decision", { repo: repoFull, issue: o.issue, pr: o.pr ?? null, action: o.action, reason: String(o.reason || o.summary || o.failedCheck || o.detail || "").replace(/\s+/g, " ").slice(0, 200) || undefined });
        }
      }
      if (!REJECTED[o?.action] || !o.issue) continue;
      const detail = String(o.reason || o.summary || o.failedCheck || o.detail || "").replace(/\s+/g, " ").slice(0, 240);
      const prev = state.getItem(repoFull, o.issue)?.fixRejections || [];
      state.upsertItem(repoFull, o.issue, { fixRejections: [...prev, `${new Date().toISOString().slice(11, 16)} UTC: ${REJECTED[o.action]}${detail ? ` (${detail})` : ""}`].slice(-3) });
      // The same failure twice (or the attempt budget used up): stop and ask the owner once.
      const seen = recordFailure(state, repoFull, o.issue, { stage: "pr_pilot", check: o.action, text: detail || REJECTED[o.action] });
      const it = state.getItem(repoFull, o.issue) || {};
      if (shouldStop(seen) && !it.stopRepeating) {
        state.upsertItem(repoFull, o.issue, { stopRepeating: true });
        void editIssueLabels(repoConfig.owner, repoConfig.name, o.issue, { add: [config.labels.needsApproval] }).catch(() => {});
        void commentOnIssue(
          repoConfig.owner,
          repoConfig.name,
          o.issue,
          `### Stopped: the same failure keeps coming back\n\nThe factory stopped fixing PR #${o.pr} because ${seen.repeats >= 2 ? "the same failure happened again" : "the attempt budget is used up"}:\n\n${failureSummary(state.getItem(repoFull, o.issue))}\n\nDecide in Mission Control (Needs you): retry with instructions, Merge anyway, return to the queue, or close.`
        ).catch(() => {});
      }
    }
    return pushOutcome(...items);
  };
  // A factory PR whose issue was closed (by the owner or on GitHub) is finished: close it instead of
  // fixing it, and stop counting it as open work.
  const issueOfPr = (pr) => Number(/^factory\/issue-(\d+)-/.exec(pr.headRefName || "")?.[1]) || null;
  const linked = [...new Set(openPrs.map(issueOfPr).filter(Boolean))];
  if (linked.length > 0) {
    const issueStates = await fetchIssueStates(repoConfig.owner, repoConfig.name, linked).catch(() => new Map());
    const closedIssue = (pr) => issueStates.get(issueOfPr(pr)) === "CLOSED";
    for (const pr of openPrs.filter(closedIssue)) {
      const issueNumber = issueOfPr(pr);
      await closePullRequest(repoConfig.owner, repoConfig.name, pr.number, `Closing: issue #${issueNumber} is closed, so this PR is no longer needed. The branch is kept.`).catch(() => {});
      state.upsertItem(repoFull, issueNumber, { stage: "completed", closedAt: new Date().toISOString(), reason: `Issue #${issueNumber} closed; PR #${pr.number} closed` });
      logger.info("shepherd_pr_closed_issue_closed", { repo: repoFull, pr: pr.number, issue: issueNumber });
      outcomes.push({ pr: pr.number, issue: issueNumber, action: "pr_closed" });
    }
    openPrs = openPrs.filter((pr) => !closedIssue(pr));
  }
  // Reconcile: tracked issues closed on GitHub are finished here too (no stale pipeline card, no slot
  // under the open-PR limit). Merged/deploying items are left alone: merging closes their issue on purpose.
  const lingering = (state.listItems?.() || []).filter(
    (it) => it.repo === repoFull && ["blocked", "waiting_dependency", "pr_open", "ready_for_review", "needs_owner_approval"].includes(it.stage)
  );
  if (lingering.length > 0) {
    const states = await fetchIssueStates(repoConfig.owner, repoConfig.name, lingering.map((it) => it.issueNumber)).catch(() => new Map());
    for (const it of lingering.filter((i) => states.get(i.issueNumber) === "CLOSED")) {
      state.upsertItem(repoFull, it.issueNumber, { stage: "completed", closedAt: new Date().toISOString(), reason: `Issue #${it.issueNumber} closed on GitHub` });
      finishIssuePipeline(repoFull, it.issueNumber);
      outcomes.push({ pr: it.prNumber ?? null, issue: it.issueNumber, action: "issue_closed_reconciled" });
    }
  }

  for (const prSummary of openPrs) {
    const prKey = `${repoFull}#${prSummary.number}`;
    if (inFlightPrPilotKeys.has(prKey)) {
      logger.info("pr_pilot_already_in_flight", { repo: repoFull, pr: prSummary.number });
      outcomes.push({ pr: prSummary.number, action: "pr_pilot_in_progress" });
      continue;
    }
    inFlightPrPilotKeys.add(prKey);
    try {
    const pr = await fetchPrDetails(repoConfig.owner, repoConfig.name, prSummary.number);
    if (!pr || pr.state !== "OPEN") continue;
    if (pr.isDraft) {
      // Factory drafts are still in Gate B on the orchestrator; human drafts are not ready yet.
      outcomes.push({ pr: pr.number, action: "draft_in_progress" });
      continue;
    }

    let issueNumber = parseIssueNumberFromPr(pr.headRefName, prSummary.title);
    let saved = issueNumber ? state.getItem(repoFull, issueNumber) : null;
    if (!saved && typeof state?.listItems === "function") {
      const matched = state
        .listItems()
        .find(
          (it) =>
            it.repo === repoFull &&
            (it.prNumber === pr.number || (pr.headRefName && it.branch === pr.headRefName))
        );
      if (matched) {
        saved = matched;
        issueNumber = matched.issueNumber;
      }
    }
    // Verification is bound to this exact PR: another PR (or a non-factory branch whose
    // title merely mentions the issue number) must never inherit a tracked item's Gate B pass.
    const prBound =
      Boolean(saved) &&
      (saved.prNumber === pr.number || (Boolean(pr.headRefName) && saved.branch === pr.headRefName));
    const ci = summarizeCiRollup(pr, repoConfig.requiredCiChecks);
    const { unresolvedThreads, actionableComments, advisoryThreads = [] } = collectActionablePrFeedback(
      pr,
      saved?.addressedFeedbackIds || [],
      { allowedBots: [...(config.reviewBots || []), ...devinReviewerLogins()] }
    );
    // Owner decisions written on the issue since the pull request opened count as feedback to address before merging.
    let ownerAnswers = [];
    if (prBound && issueNumber) {
      const issueComments = await fetchIssueComments(repoConfig.owner, repoConfig.name, issueNumber, 30).catch(() => []);
      const decisions = ownerDecisionComments({ comments: issueComments, since: pr.createdAt || saved?.createdAt || "", addressed: saved?.addressedFeedbackIds || [], allowedBots: config.reviewBots || [] });
      ownerAnswers = decisions;
      if (decisions.length > 0) {
        actionableComments.push(...decisions);
        logger.info("owner_decisions_on_issue", { repo: repoFull, pr: pr.number, issue: issueNumber, count: decisions.length });
      }
    }
    const totalUnresolvedFeedback = unresolvedThreads.length + actionableComments.length;
    // Devin's analysis comments (observations and suggestions) do not hold the merge: each is answered once as a
    // follow-up and resolved, and kept on the issue's record.
    if (prBound && issueNumber && advisoryThreads.length > 0) {
      const noted = [];
      for (const t of advisoryThreads.slice(0, 12)) {
        const first = t.comments?.nodes?.[0];
        const title = String(first?.body || "").replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
        const ok = await replyToReviewThread(t.id, "Noted as a follow-up: this is an analysis comment (an observation or suggestion), not a defect, so it does not hold this pull request. The factory keeps it on the issue's record.")
          .then(() => resolveReviewThread(t.id))
          .then(() => true, () => false);
        if (ok) noted.push(`${t.path || "PR"}: ${title}`);
      }
      if (noted.length > 0) {
        const prior = state.getItem(repoFull, issueNumber)?.reviewFollowUps || [];
        state.upsertItem(repoFull, issueNumber, { reviewFollowUps: [...new Set([...prior, ...noted])].slice(-20) });
        logger.info("shepherd_advisory_comments_noted", { repo: repoFull, pr: pr.number, issue: issueNumber, count: noted.length });
      }
    }
    // Stopped after repeating the same failure: wait for the owner instead of trying again. The stop belongs to the
    // situation it was made in. It used to stay for good, so a pull request whose CI went green afterwards, or that
    // fell behind main, was never merged, rebased or looked at again until the owner clicked retry.
    if (prBound && issueNumber && saved?.stopRepeating && !saved?.retriedByOwner) {
      const verdict = stopVerdict({ saved, head: pr.headRefOid, ciState: ci.state, mergeable: pr.mergeable, feedback: totalUnresolvedFeedback });
      if (verdict.lift) {
        state.upsertItem(repoFull, issueNumber, {
          stopRepeating: false,
          stopSituation: null,
          shepherdRetries: 0,
          failures: (saved.failures || []).filter((f) => f.stage !== "pr_pilot"),
        });
        saved = state.getItem(repoFull, issueNumber);
        logger.info("pr_pilot_stop_lifted", { repo: repoFull, pr: pr.number, issue: issueNumber, why: verdict.why });
        await editIssueLabels(repoConfig.owner, repoConfig.name, issueNumber, { remove: [config.labels.needsApproval] }).catch(() => {});
        await commentOnIssue(repoConfig.owner, repoConfig.name, issueNumber, `### Resuming PR #${pr.number}\n\nThe factory had stopped on this pull request. It is continuing because ${verdict.why}.`).catch(() => {});
      } else {
        if (verdict.situation && saved.stopSituation !== verdict.situation) state.upsertItem(repoFull, issueNumber, { stopSituation: verdict.situation });
        outcomes.push({ pr: pr.number, issue: issueNumber, action: "stopped_repeating" });
        continue;
      }
    }
    // Serious design findings on a design document need the owner's decision, not fixer retries.
    const docsOnly = (pr.files?.nodes || []).length > 0 && (pr.files?.nodes || []).every((f) => /\.mdx?$/i.test(f.path || ""));
    const seriousDesign = unresolvedThreads.filter((t) => /\b(High|Critical) Severity\b/i.test(t.comments?.nodes?.[0]?.body || ""));
    if (prBound && issueNumber && docsOnly && seriousDesign.length > 0 && !saved?.retriedByOwner && saved?.stage !== "needs_owner_approval") {
      await editIssueLabels(repoConfig.owner, repoConfig.name, issueNumber, { add: [config.labels.needsApproval], remove: [config.labels.inProgress] }).catch(() => {});
      await commentOnIssue(
        repoConfig.owner,
        repoConfig.name,
        issueNumber,
        `### Design decision needed (PR #${pr.number})\n\nReviewers found ${seriousDesign.length} serious design problem(s) in this design document. They need your decision, not automatic fix attempts:\n\n${seriousDesign
          .map((t) => `- ${String(t.comments?.nodes?.[0]?.body || "").replace(/<[^>]*>/g, "").replace(/\s+/g, " ").slice(0, 300)}`)
          .join("\n")}\n\nApprove in Mission Control with the design you want (the factory writes it up and answers the threads), or close the PR.`
      ).catch(() => {});
      state.upsertItem(repoFull, issueNumber, { stage: "needs_owner_approval", reason: `Design decision needed: ${seriousDesign.length} serious review finding(s) on PR #${pr.number}` });
      outcomes.push({ pr: pr.number, issue: issueNumber, action: "needs_owner_decision" });
      continue;
    }

    const prLogger =
      typeof logger?.child === "function"
        ? logger.child({ repo: repoFull, issue: issueNumber, pr: pr.number })
        : logger;

    logger.info("shepherd_pr_inspect", {
      repo: repoFull,
      pr: pr.number,
      issue: issueNumber,
      ciState: ci.state,
      mergeable: pr.mergeable || "UNKNOWN",
      unresolvedThreads: unresolvedThreads.length,
      actionableComments: actionableComments.length,
    });

    // Failed conflict attempts count toward a rebuild only while the conflict lasts. The count used to stay after a
    // conflict was resolved, so the next, unrelated conflict rebuilt the pull request on sight (#1099's #1486).
    if (prBound && issueNumber && pr.mergeable === "MERGEABLE" && Number(saved?.conflictAttempts) > 0) {
      state.upsertItem(repoFull, issueNumber, { conflictAttempts: 0 });
      saved.conflictAttempts = 0;
    }
    // The factory pushes only to its own branches (assertPushableBranch). A pull request on any other branch (opened
    // by a person or by Devin) is left to its author: running a fixer on it ended in "Refusing to push", which
    // failed the whole PR Pilot pass, so the other pull requests in it were not looked at.
    const prefix = process.env.FACTORY_BRANCH_PREFIX || "factory/";
    if (!String(pr.headRefName || "").startsWith(prefix) && (ci.state === "FAILURE" || totalUnresolvedFeedback > 0 || pr.mergeable === "CONFLICTING")) {
      outcomes.push({ pr: pr.number, issue: issueNumber, action: "not_factory_branch" });
      continue;
    }

    // 0. Zero-token deterministic auto-resolver for threat-model conflicts
    if (pr.mergeable === "CONFLICTING" && pr.headRefName) {
      const wt = await createIssueWorktree({
        reposDir: config.runtime.reposDir,
        worktreesDir: config.runtime.worktreesDir,
        repoConfig,
        issueNumber: issueNumber || pr.number,
        title: saved?.title || `pr-${pr.number}`,
      });
      try {
        await checkoutPrBranch(wt.worktreePath, pr.headRefName);
        const conflictRes = await tryResolveThreatModelConflict({
          worktreePath: wt.worktreePath,
          baseBranch: repoConfig.defaultBranch || "main",
          logger: prLogger,
          generatedFiles: repoConfig.generatedFiles || [],
        });
        if (conflictRes.resolved) {
          const pushRes = await runCmd("git", [...gitAuthArgs(), "push", "--no-verify", "origin", pr.headRefName], {
            cwd: wt.worktreePath,
            timeoutMs: 60_000,
          });
          if (pushRes.code === 0) {
            logger.info("shepherd_pr_conflict_auto_resolved", {
              repo: repoFull,
              pr: pr.number,
              issue: issueNumber,
              method: conflictRes.method,
              stats: conflictRes.stats || null,
            });
            outcomes.push({
              pr: pr.number,
              issue: issueNumber,
              action: "conflict_auto_resolved",
              method: conflictRes.method,
            });
            continue;
          }
        } else {
          logger.warn("shepherd_pr_conflict_unresolved", {
            repo: repoFull,
            pr: pr.number,
            issue: issueNumber,
            reason: conflictRes.reason,
            conflictedFiles: conflictRes.conflictedFiles || [],
          });
        }
      } finally {
        await removeIssueWorktree(wt.basePath, wt.worktreePath);
      }
    }

    if (prBound && issueNumber) {
      // Eval signals: CI result on the first checked commit, CI failures after a Gate B pass, and
      // review findings Gate B missed (verifier calibration).
      updateAttempt(state, repoFull, issueNumber, (a) => {
        if ((ci.state === "SUCCESS" || ci.state === "FAILURE") && !a.ciFirstResult) a.ciFirstResult = ci.state;
        if (ci.state === "FAILURE" && a.lastCiFailureHead !== pr.headRefOid) {
          a.lastCiFailureHead = pr.headRefOid;
          if (a.verdicts?.some((v) => v.passed)) a.ciFailuresAfterGateB = (a.ciFailuresAfterGateB || 0) + 1;
        }
        if (totalUnresolvedFeedback > 0 && a.lastFeedbackHead !== pr.headRefOid) {
          a.lastFeedbackHead = pr.headRefOid;
          a.reviewFindingRounds = (a.reviewFindingRounds || 0) + 1;
          // Per reviewer, so the cost of each late signal (Bugbot, Devin, a person) can be compared.
          const by = (a.reviewRoundsBy ||= {});
          const kinds = new Set([...unresolvedThreads.map((t) => reviewerKind(t.comments?.nodes?.[0]?.author?.login)), ...actionableComments.map((c) => reviewerKind(c.author))]);
          for (const kind of kinds) by[kind] = (by[kind] || 0) + 1;
        }
      });
    }

    // 1. Handle CI failures, unresolved review threads / PR comments (Devin Review / Cursor / Copilot / human), or merge conflicts
    //    immediately, even while CI is still running, instead of waiting for pending checks.
    if (ci.state === "FAILURE" || totalUnresolvedFeedback > 0 || pr.mergeable === "CONFLICTING") {
      if (!issueNumber) continue;
      if (pr.autoMergeRequest) {
        // Fix commits need a fresh review before merging; GitHub must not merge them on CI alone.
        await disablePrAutoMerge(repoConfig.owner, repoConfig.name, pr.number).catch(() => {});
      }

      // A fixer asked the owner a question on this pull request and nothing has changed that needs work without the
      // answer: wait. PR #1492 ran its fixer 40 times in 9 hours (about 3 hours of Opus), each run redoing the same 12
      // fixes and asking the same question, because a pass did not know the question was still open.
      if (prBound && issueNumber && waitingForOwnerAnswer({ saved, ownerAnswers, ciState: ci.state, mergeable: pr.mergeable })) {
        outcomes.push({ pr: pr.number, issue: issueNumber, action: "waiting_for_owner_decision" });
        continue;
      }

      const retries = (saved?.shepherdRetries ?? 0) + 1;
      // A PR whose only problem is merge conflicts is rebuilt on the latest main once patching the
      // conflicts has failed (FACTORY_CONFLICT_REBUILD_AFTER attempts, default 1), not blocked after 3.
      const conflicted = pr.mergeable === "CONFLICTING";
      const onlyConflicts = conflicted && ci.state !== "FAILURE" && totalUnresolvedFeedback === 0;
      // Two attempts, not one: a rebuild throws away an implemented and reviewed change and builds it again from
      // nothing (8 rebuilds in three days, each several hours of agent time).
      const rebuildAfter = Math.max(0, Number(process.env.FACTORY_CONFLICT_REBUILD_AFTER ?? 2));
      // Still conflicting after the deterministic resolver (threat model, generated files): rebuild on the latest
      // main instead of patching a stale branch, once an attempt has failed, or straight away when the owner
      // asked for a retry. Conflicts plus CI failures or review findings qualify too.
      // Only failed attempts at the conflict count. A review fix the gates rejected says nothing about the conflict:
      // PR #1437 (1,700 reviewed lines) was closed and rebuilt after one such rejection.
      const failedAttempts = saved?.conflictAttempts ?? 0;
      // An owner's retry no longer rebuilds a conflicting pull request at once: the conflict is patched first, like
      // any other. A retry of #1155 closed its reviewed pull request #1335 and started it over.
      if (conflicted && (failedAttempts >= rebuildAfter || retries > config.budgets.maxFixRetries)) {
        await rebuildPrOnFreshMain({ config, repoConfig, state, repoFull, issueNumber, pr, logger: prLogger });
        outcomes.push({ pr: pr.number, issue: issueNumber, action: "rebuilt_on_main" });
        continue;
      }
      if (conflicted) state.upsertItem(repoFull, issueNumber, { conflictAttempts: (saved?.conflictAttempts ?? 0) + 1 });
      if (retries > config.budgets.maxFixRetries) {
        if (saved?.stage === "blocked") {
          outcomes.push({ pr: pr.number, issue: issueNumber, action: "already_blocked" });
          continue;
        }
        const detail =
          ci.state === "FAILURE"
            ? `CI failed (${ci.failedChecks.join(", ") || "checks failing"})`
            : totalUnresolvedFeedback > 0
              ? `${totalUnresolvedFeedback} unresolved review item(s)`
              : "unresolved merge conflicts";
        const rejections = saved?.fixRejections || [];
        const blockReason = `Factory PR #${pr.number} exceeded PR Pilot fix retries (${config.budgets.maxFixRetries}): ${detail}. Marking \`${config.labels.blocked}\` for human review.${
          rejections.length ? `\n\nWhy the last attempts were not pushed:\n${rejections.map((r) => `- ${r}`).join("\n")}` : ""
        }${
          saved?.escalated
            ? "\n\nThis retry already used the strongest model. Retry again only with instructions (what to change or decide)."
            : "\n\nA plain retry runs once more with the strongest model; adding instructions in Mission Control works better."
        }`;
        await editIssueLabels(repoConfig.owner, repoConfig.name, issueNumber, {
          add: [config.labels.blocked],
          remove: [config.labels.inProgress],
        });
        await commentOnIssue(repoConfig.owner, repoConfig.name, issueNumber, blockReason);
        lessonsStore?.addLesson(repoFull, { source: "blocked", rule: blockReason, issueNumber });
        state.upsertItem(repoFull, issueNumber, {
          stage: "blocked",
          shepherdRetries: retries,
          reason: blockReason,
        });
        outcomes.push({ pr: pr.number, issue: issueNumber, action: "blocked" });
        continue;
      }

      // Daily fixer budget per pull request: automatic resets (unblock research, a lifted stop) cannot loop past it.
      const fixBudget = prFixBudget(saved);
      if (prBound && issueNumber && !fixBudget.allowed && (totalUnresolvedFeedback > 0 || ci.state === "FAILURE" || pr.mergeable === "CONFLICTING")) {
        if (saved?.stage !== "blocked") {
          const reason = `PR #${pr.number}: the fixer ran ${fixBudget.runs} times in 24 hours (budget ${fixBudget.limit}) and the gates still reject the result. Stopped to save agent time; retry with instructions, or raise FACTORY_PR_FIX_RUNS_PER_DAY.`;
          state.upsertItem(repoFull, issueNumber, { stage: "blocked", reason });
          await editIssueLabels(repoConfig.owner, repoConfig.name, issueNumber, { add: [config.labels.blocked], remove: [config.labels.inProgress] }).catch(() => {});
          await commentOnIssue(repoConfig.owner, repoConfig.name, issueNumber, `### Factory Blocked\n\n${reason}`).catch(() => {});
          logger.warn("pr_fix_budget_used", { repo: repoFull, pr: pr.number, issue: issueNumber, runs: fixBudget.runs });
        }
        outcomes.push({ pr: pr.number, issue: issueNumber, action: "fix_budget_used" });
        continue;
      }

      const wt = await createIssueWorktree({
        reposDir: config.runtime.reposDir,
        worktreesDir: config.runtime.worktreesDir,
        repoConfig,
        issueNumber,
        title: saved?.title || `issue-${issueNumber}`,
      });

      try {
        await checkoutPrBranch(wt.worktreePath, pr.headRefName);
        // A saved attempt for an older head is stale (someone pushed): drop it.
        if (saved?.prFixWip && saved.prFixWip.head !== pr.headRefOid) {
          state.upsertItem(repoFull, issueNumber, { prFixWip: null });
          await deleteCheckpoint({ basePath: wt.basePath, issueNumber: prFixKey(issueNumber) }).catch(() => {});
          saved = state.getItem(repoFull, issueNumber);
        }

        let conflictedFiles = [];
        if (pr.mergeable === "CONFLICTING") {
          const baseBranch = repoConfig.defaultBranch || "main";
          await runCmd(
            "git",
            [...gitAuthArgs(), "fetch", "origin", `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`],
            {
              cwd: wt.worktreePath,
              timeoutMs: 60_000,
            }
          );
          const mergeRes = await runCmd("git", ["merge", "--no-commit", "--no-ff", `origin/${baseBranch}`], {
            cwd: wt.worktreePath,
            timeoutMs: 60_000,
          });
          await ensureWorkerOwnership(wt.worktreePath, { force: true });
          const unmergedRes = await runCmd("git", ["diff", "--name-only", "--diff-filter=U"], {
            cwd: wt.worktreePath,
            timeoutMs: 15_000,
          });
          conflictedFiles = unmergedRes.stdout
            .split(/\r?\n/)
            .map((f) => f.trim())
            .filter(Boolean);
          const merge = classifyMerge({ code: mergeRes.code, conflictedFiles });
          if (merge === "failed") {
            // Git could not merge at all (not a conflict). Nothing was learned about the pull request, so this pass
            // does not count as a failed attempt and must not lead to a rebuild.
            logger.error("shepherd_merge_failed", { repo: repoFull, pr: pr.number, issue: issueNumber, code: mergeRes.code, error: String(mergeRes.stderr || mergeRes.stdout || "").trim().slice(-400) });
            state.upsertItem(repoFull, issueNumber, { conflictAttempts: saved?.conflictAttempts ?? 0 });
            outcomes.push({ pr: pr.number, issue: issueNumber, action: "merge_failed", reason: String(mergeRes.stderr || "").trim().split("\n").pop()?.slice(0, 160) });
            continue;
          }
          // A generated file conflicts whenever both sides regenerated it. Main's copy is taken and the file is
          // rebuilt from the merged sources by Gate A's codegen step; the agent resolves only the files people wrote.
          const generated = takeGeneratedFromMain(conflictedFiles, repoConfig.generatedFiles || []);
          if (generated.taken.length > 0 && generated.rest.length > 0) {
            for (const f of generated.taken) {
              await runCmd("git", ["checkout", "--theirs", "--", f], { cwd: wt.worktreePath, timeoutMs: 30_000 });
              await runCmd("git", ["add", "--", f], { cwd: wt.worktreePath, timeoutMs: 30_000 });
            }
            logger.info("shepherd_generated_conflicts_taken_from_main", { repo: repoFull, pr: pr.number, issue: issueNumber, files: generated.taken });
            conflictedFiles = generated.rest;
          }
          if (merge === "clean" && onlyConflicts) {
            // GitHub said "conflicting" but the default branch merges cleanly here: finish the merge and push it.
            await commitAndPush(wt.worktreePath, pr.headRefName, `chore: merge origin/${baseBranch} into ${pr.headRefName}`);
            state.upsertItem(repoFull, issueNumber, { conflictAttempts: 0 });
            logger.info("shepherd_pr_branch_updated", { repo: repoFull, pr: pr.number, issue: issueNumber });
            outcomes.push({ pr: pr.number, issue: issueNumber, action: "branch_updated" });
            continue;
          }
        }

        if (totalUnresolvedFeedback > 0) {
          // Every finding a reviewer raised after the factory's own gates is a lesson for the next implementer.
          for (const t of unresolvedThreads.slice(0, 6)) {
            const first = t.comments?.nodes?.[0];
            const rule = reviewLesson({ login: first?.author?.login, path: t.path, body: first?.body });
            if (rule) lessonsStore?.addLesson(repoFull, { source: "pr_review", rule, issueNumber });
          }
          for (const c of actionableComments.slice(0, 3)) {
            const rule = reviewLesson({ login: c.author, body: c.body });
            if (rule) lessonsStore?.addLesson(repoFull, { source: "pr_review", rule, issueNumber });
          }
          const feedbackPayload = [
            ...unresolvedThreads.map((t) => ({ kind: "thread", ...t })),
            ...actionableComments,
          ];
          const conflictNote =
            conflictedFiles.length > 0
              ? `\n\n## Merge Conflicts with origin/${repoConfig.defaultBranch || "main"}\nAlso resolve all git conflict markers (<<<<<<< / ======= / >>>>>>>) in these files before finishing:\n${conflictedFiles.map((f) => `- ${f}`).join("\n")}`
              : "";
          let ciFailureNote = "";
          if (ci.state === "FAILURE") {
            const ciLogs = await ciFailureExcerpt(repoConfig, pr.headRefOid);
            ciFailureNote = `\n\n## GitHub Actions CI Failures\nAlso fix these failing CI checks in the same pass:\n${ci.failedChecks.join("\n")}${ciLogs ? `\n\n${ciLogs}` : ""}`;
          }
          // Continue the attempt the gates rejected last pass (same head): its changes are restored, not redone.
          const wip = saved?.prFixWip?.head === pr.headRefOid ? saved.prFixWip : null;
          const restoredWip = wip ? await restoreCheckpoint({ worktreePath: wt.worktreePath, issueNumber: prFixKey(issueNumber) }).catch(() => ({ restored: false })) : null;
          const continueNote = continuationNote(wip, restoredWip);
          if (restoredWip?.restored) prLogger.info("pr_fix_continued", { pr: pr.number, files: restoredWip.files, failedAt: wip.failedAt, resumed: Boolean(wip.sessionId) });
          const priorFeedbackNote = continueNote ? "" : saved?.lastShepherdFeedback
            ? `\n\n## Previous Attempt Failure (MUST FIX THIS TIME)\nYour previous shepherd attempt was rejected with the following feedback — address every item below in addition to the PR comments:\n${saved.lastShepherdFeedback}`
            : "";
          // The fixer follows the same project rules as the implementer: a fix that breaks one costs another round.
          const fixerRules = projectRules({ repoConfig, stateFile: config.runtime.stateFile, worktreePath: wt.worktreePath, maxChars: 6000 });
          const rulesNote = fixerRules ? `\n\n## Project Rules (Mandatory: the reviewer rejects a fix that breaks one)\n${fixerRules}` : "";
          const prompt = renderPrompt("review-shepherd", {
            PR_NUMBER: pr.number,
            ISSUE_NUMBER: issueNumber,
            ISSUE_TITLE: saved?.title || prSummary.title,
            REVIEW_THREADS_JSON:
              (continueNote ? `${continueNote}\n` : "") + JSON.stringify(feedbackPayload, null, 2) + conflictNote + ciFailureNote + priorFeedbackNote + rulesNote + researchContext("", saved),
          });

          recordPrFixRun(state, repoFull, issueNumber);
          const res = await invokeAgent({
            config,
            state,
            logger: prLogger,
            role: "fixer",
            tier: state.getItem(repoFull, issueNumber)?.escalated ? "high" : "standard",
            prompt,
            worktreePath: wt.worktreePath,
            baseRepoPath: wt.basePath,
            readOnly: false,
            // Same agent session as the rejected attempt (Claude): it remembers what it did and why.
            resumeSessionId: restoredWip?.restored ? wip.sessionId || null : null,
            onDriverStart: ({ driver, model, role }) =>
              updateIssuePipeline(repoFull, issueNumber, {
                phase: "pr_review",
                prFixTriggered: true,
                activeDriver: driver,
                activeModel: model || "default",
                activeRole: role,
                currentStep: `PR #${pr.number} — ${driver} resolving ${totalUnresolvedFeedback} review item(s)${conflictedFiles.length > 0 ? " + conflict" : ""}${ci.state === "FAILURE" ? " + CI failure" : ""}`,
              }),
          });

          if (res.rateLimited) {
            outcomes.push({ pr: pr.number, issue: issueNumber, action: "rate_limited" });
            continue;
          }

          const parsed = extractFinalJson(res.stdout);
          if (parsed?.status === "needs_owner_approval") {
            await editIssueLabels(repoConfig.owner, repoConfig.name, issueNumber, {
              add: [config.labels.needsApproval],
              remove: [config.labels.inProgress],
            });
            await commentOnIssue(
              repoConfig.owner,
              repoConfig.name,
              issueNumber,
              `PR #${pr.number} review thread requires owner approval:\n\n${parsed.decision_needed || parsed.summary}`
            );
            state.upsertItem(repoFull, issueNumber, { stage: "needs_owner_approval", decisionAsked: { at: new Date().toISOString() } });
            outcomes.push({ pr: pr.number, issue: issueNumber, action: "needs_owner_approval" });
            // The other fixes are kept: they go through both gates below and are pushed, and the threads they answer
            // are resolved. Only the thread that needs the decision stays open. They used to be thrown away with
            // the worktree, and the next pass made them again.
            if (!parsed?.made_code_changes || process.env.FACTORY_KEEP_FIXES_WITH_QUESTION === "false") continue;
            logger.info("shepherd_fixes_kept_with_question", { repo: repoFull, pr: pr.number, issue: issueNumber, threads: (parsed?.thread_actions || []).length });
          }

          if (parsed?.made_code_changes || conflictedFiles.length > 0 || ci.state === "FAILURE") {
            updateIssuePipeline(repoFull, issueNumber, {
              phase: "pr_gate_b",
              prFixTriggered: true,
              currentStep: `PR #${pr.number} — running Gate A after review fix`,
            });
            const diff = await getDiffSummary(wt.worktreePath, repoConfig.defaultBranch);
            const gateA = await runGateA({
              config,
              repoConfig,
              issue: { number: issueNumber, labels: saved?.labels ?? [] },
              worktreePath: wt.worktreePath,
              baseRepoPath: wt.basePath,
              changedFiles: diff.changedFiles,
              logger: prLogger,
            });
            if (!gateA.passed) {
              const failedStep = gateA.results?.find((r) => !r.passed);
              const gateAFailNote = `Gate A failed (${failedStep?.name || "check"}):\n${String(failedStep?.output || "").slice(-1500)}`;
              state.upsertItem(repoFull, issueNumber, {
                shepherdRetries: retries,
                lastShepherdFeedback: gateAFailNote,
              });
              // Keep the rejected attempt: the next pass continues it instead of redoing every fix.
              const ckA = await saveCheckpoint({ worktreePath: wt.worktreePath, issueNumber: prFixKey(issueNumber) }).catch(() => null);
              if (ckA?.saved) state.upsertItem(repoFull, issueNumber, { prFixWip: wipRecord({ head: pr.headRefOid, sha: ckA.sha, failedAt: "gate_a", feedback: gateAFailNote, threadActions: parsed?.thread_actions, res }) });
              outcomes.push({ pr: pr.number, issue: issueNumber, action: "shepherd_gate_a_failed" });
              continue;
            }
            updateIssuePipeline(repoFull, issueNumber, {
              phase: "pr_gate_b",
              currentStep: `PR #${pr.number} — running Gate B (Independent Verifier) on review fix`,
            });
            let gateB = await runGateB({
              config,
              repoConfig,
              state,
              logger: prLogger,
              issue: {
                number: issueNumber,
                title: saved?.title || prSummary.title || `Issue #${issueNumber}`,
                body: saved?.body || "",
                labels: saved?.labels ?? [],
              },
              gateA,
              diffSummary: diff,
              worktreePath: wt.worktreePath,
              baseRepoPath: wt.basePath,
              implementerDriver: res.driver || null,
            });
            if (gateB.rateLimited) {
              outcomes.push({ pr: pr.number, issue: issueNumber, action: "rate_limited" });
              continue;
            }
            // The rework fixer's result (its session is the one to continue if the gates reject this pass).
            let reworkRes = null;
            if (!gateB.passed && !gateB.malformed) {
              // Run 1 immediate in-worktree Gate B rework turn so we don't discard valid progress
              prLogger.warn("shepherd_gate_b_rework_start", {
                pr: pr.number,
                defects: gateB.verdict?.defects?.length ?? 0,
              });
              updateIssuePipeline(repoFull, issueNumber, {
                phase: "pr_gate_b",
                currentStep: `PR #${pr.number} — reworking ${gateB.verdict?.defects?.length ?? 0} Gate B defect(s) in-place`,
              });
              const reworkPrompt = renderPrompt("fixer", {
                PROJECT_RULES: projectRules({ repoConfig, stateFile: config.runtime.stateFile, worktreePath: wt.worktreePath }),
                ISSUE_NUMBER: issueNumber,
                ISSUE_TITLE: saved?.title || prSummary.title || `Issue #${issueNumber}`,
                FAILURE_STAGE: `PR #${pr.number} Shepherd Gate B (Independent Verifier)`,
                FAILURE_DETAILS: JSON.stringify(gateB.verdict, null, 2),
                PREVIOUS_ATTEMPTS: "(in-worktree shepherd rework)",
                ISSUE_BODY: researchContext(saved?.body || "", saved),
              });
              recordPrFixRun(state, repoFull, issueNumber);
              reworkRes = await invokeAgent({
                config,
                state,
                logger: prLogger,
                role: "fixer",
                tier: state.getItem(repoFull, issueNumber)?.escalated ? "high" : "standard",
                prompt: reworkPrompt,
                worktreePath: wt.worktreePath,
                baseRepoPath: wt.basePath,
                readOnly: false,
              });
              if (!reworkRes.rateLimited) {
                const reworkDiff = await getDiffSummary(wt.worktreePath, repoConfig.defaultBranch);
                const reworkGateA = await runGateA({
                  config,
                  repoConfig,
                  issue: { number: issueNumber, labels: saved?.labels ?? [] },
                  worktreePath: wt.worktreePath,
                  baseRepoPath: wt.basePath,
                  changedFiles: reworkDiff.changedFiles,
                  logger: prLogger,
                });
                if (reworkGateA.passed) {
                  gateB = await runGateB({
                    config,
                    repoConfig,
                    state,
                    logger: prLogger,
                    issue: {
                      number: issueNumber,
                      title: saved?.title || prSummary.title || `Issue #${issueNumber}`,
                      body: saved?.body || "",
                      labels: saved?.labels ?? [],
                    },
                    gateA: reworkGateA,
                    diffSummary: reworkDiff,
                    worktreePath: wt.worktreePath,
                    baseRepoPath: wt.basePath,
                    implementerDriver: reworkRes.driver || res.driver || null,
                  });
                }
              }
            }
            if (gateB.rateLimited) {
              outcomes.push({ pr: pr.number, issue: issueNumber, action: "rate_limited" });
              continue;
            }
            if (!gateB.passed) {
              logger.warn("shepherd_gate_b_rejected", {
                repo: repoFull,
                pr: pr.number,
                issue: issueNumber,
                summary: gateB.verdict?.summary?.slice(0, 240) || "Gate B rejected shepherd fix",
              });
              state.upsertItem(repoFull, issueNumber, {
                shepherdRetries: retries,
                lastShepherdFeedback: JSON.stringify(gateB.verdict || {}, null, 2).slice(0, 3500),
              });
              const ckB = await saveCheckpoint({ worktreePath: wt.worktreePath, issueNumber: prFixKey(issueNumber) }).catch(() => null);
              if (ckB?.saved) state.upsertItem(repoFull, issueNumber, { prFixWip: wipRecord({ head: pr.headRefOid, sha: ckB.sha, failedAt: "gate_b", feedback: JSON.stringify({ summary: gateB.verdict?.summary, defects: gateB.verdict?.defects }, null, 2), threadActions: parsed?.thread_actions, res: reworkRes?.sessionId ? reworkRes : res }) });
              outcomes.push({ pr: pr.number, issue: issueNumber, action: "shepherd_gate_b_failed" });
              continue;
            }
            updateIssuePipeline(repoFull, issueNumber, {
              phase: "pr_review",
              currentStep: `PR #${pr.number} — Gate B passed, pushing verified fix & resolving threads`,
            });
            await commitAndPush(
              wt.worktreePath,
              pr.headRefName,
              `fix(#${issueNumber}): address PR #${pr.number} review feedback`
            );
            if (saved?.prFixWip) {
              state.upsertItem(repoFull, issueNumber, { prFixWip: null });
              await deleteCheckpoint({ basePath: wt.basePath, issueNumber: prFixKey(issueNumber) }).catch(() => {});
            }
            state.upsertItem(repoFull, issueNumber, { lastShepherdFeedback: "" });
          }

          const inlineThreadIds = new Set(unresolvedThreads.map((t) => t.id));
          const topLevelReplies = [];
          for (const act of parsed?.thread_actions ?? []) {
            if (!act.thread_id || !act.reply) continue;
            if (inlineThreadIds.has(act.thread_id)) {
              await replyToReviewThread(act.thread_id, act.reply);
              if (act.resolve && act.disposition !== "needs_owner_approval") {
                await resolveReviewThread(act.thread_id);
              }
            } else {
              topLevelReplies.push(`- **${act.disposition || "addressed"}**: ${act.reply}`);
            }
          }
          if (actionableComments.length > 0) {
            const summaryBody = [
              "<!-- factory-shepherd:addressed -->",
              `Addressed ${actionableComments.length} PR review comment(s):`,
              ...(topLevelReplies.length > 0
                ? topLevelReplies
                : [parsed?.summary || "Updated PR and verified Gate A checks."]),
            ].join("\n");
            await commentOnIssue(repoConfig.owner, repoConfig.name, pr.number, summaryBody);
            const mergedAddressed = Array.from(
              new Set([...(saved?.addressedFeedbackIds || []), ...actionableComments.map((c) => c.id)])
            ).slice(-100);
            state.upsertItem(repoFull, issueNumber, { addressedFeedbackIds: mergedAddressed });
          }
        } else if (conflictedFiles.length > 0) {
          const prompt = renderPrompt("fixer", {
            PROJECT_RULES: projectRules({ repoConfig, stateFile: config.runtime.stateFile, worktreePath: wt.worktreePath }),
            ISSUE_NUMBER: issueNumber,
            ISSUE_TITLE: saved?.title || prSummary.title,
            FAILURE_STAGE: `Git Merge Conflicts with origin/${repoConfig.defaultBranch || "main"}`,
            FAILURE_DETAILS: `Resolve all git merge conflict markers (<<<<<<< / ======= / >>>>>>>) in:\n${conflictedFiles.map((f) => `- ${f}`).join("\n")}\nPreserve both main's changes and this PR's changes cleanly.`,
            PREVIOUS_ATTEMPTS: "(none)",
            ISSUE_BODY: researchContext(saved?.body || "", saved),
          });
          const leaveAlone = [...conflictedFiles, ...(repoConfig.generatedFiles || []).map((g) => (typeof g === "string" ? g : g?.path)).filter(Boolean)];
          const outsideBefore = await changesOutside(wt.worktreePath, leaveAlone);
          const res = await invokeAgent({
            config,
            state,
            logger: prLogger,
            role: "fixer",
            tier: state.getItem(repoFull, issueNumber)?.escalated ? "high" : "standard",
            prompt,
            worktreePath: wt.worktreePath,
            baseRepoPath: wt.basePath,
            readOnly: false,
            onDriverStart: ({ driver, model, role }) =>
              updateIssuePipeline(repoFull, issueNumber, {
                phase: "pr_review",
                prFixTriggered: true,
                activeDriver: driver,
                activeModel: model || "default",
                activeRole: role,
                currentStep: `PR #${pr.number} — ${driver} resolving ${unresolvedThreads.length} review thread(s)${conflictedFiles.length > 0 ? " + merge conflict" : ""}`,
              }),
          });
          if (res.rateLimited) {
            outcomes.push({ pr: pr.number, issue: issueNumber, action: "rate_limited" });
            continue;
          }
          updateIssuePipeline(repoFull, issueNumber, {
            phase: "pr_gate_b",
            prFixTriggered: true,
            currentStep: `PR #${pr.number} — running Gate A after conflict fix`,
          });
          const diff = await getDiffSummary(wt.worktreePath, repoConfig.defaultBranch);
          const gateA = await runGateA({
            config,
            repoConfig,
            issue: { number: issueNumber, labels: saved?.labels ?? [] },
            worktreePath: wt.worktreePath,
            baseRepoPath: wt.basePath,
            changedFiles: diff.changedFiles,
            logger: prLogger,
          });
          // The change was reviewed before the conflict. When the resolution touched nothing but the conflicted files
          // and no marker is left, the checks above are the guard and the full review is not run again: it judges the
          // whole pull request anew, can reject it for something unrelated, and the resolution is then not pushed while
          // main moves on. GitHub's own checks and review bots still run on the push. FACTORY_CONFLICT_SKIP_REVIEW=false
          // turns this off.
          const scoped =
            gateA.passed &&
            process.env.FACTORY_CONFLICT_SKIP_REVIEW !== "false" &&
            outsideBefore !== null &&
            outsideBefore === (await changesOutside(wt.worktreePath, leaveAlone)) &&
            !(await hasConflictMarkers(wt.worktreePath, conflictedFiles));
          if (scoped) {
            logger.info("shepherd_conflict_fix_scoped", { repo: repoFull, pr: pr.number, issue: issueNumber, files: conflictedFiles.length });
            await commitAndPush(wt.worktreePath, pr.headRefName, `fix(#${issueNumber}): resolve merge conflicts with ${repoConfig.defaultBranch || "main"}`);
            state.upsertItem(repoFull, issueNumber, { conflictAttempts: 0 });
            outcomes.push({ pr: pr.number, issue: issueNumber, action: "conflict_resolved" });
            continue;
          }
          if (gateA.passed) {
            updateIssuePipeline(repoFull, issueNumber, {
              phase: "pr_gate_b",
              currentStep: `PR #${pr.number} — running Gate B (Independent Verifier) on conflict fix`,
            });
            const gateB = await runGateB({
              config,
              repoConfig,
              state,
              logger,
              issue: {
                number: issueNumber,
                title: saved?.title || prSummary.title || `Issue #${issueNumber}`,
                body: saved?.body || "",
                labels: saved?.labels ?? [],
              },
              gateA,
              diffSummary: diff,
              worktreePath: wt.worktreePath,
              baseRepoPath: wt.basePath,
              implementerDriver: res.driver || null,
            });
            if (gateB.rateLimited) {
              outcomes.push({ pr: pr.number, issue: issueNumber, action: "rate_limited" });
              continue;
            }
            if (!gateB.passed) {
              logger.warn("shepherd_gate_b_rejected", {
                repo: repoFull,
                pr: pr.number,
                issue: issueNumber,
                summary: gateB.verdict?.summary?.slice(0, 240) || "Gate B rejected conflict fix",
              });
              state.upsertItem(repoFull, issueNumber, { shepherdRetries: retries });
              outcomes.push({ pr: pr.number, issue: issueNumber, action: "shepherd_gate_b_failed" });
              continue;
            }
            updateIssuePipeline(repoFull, issueNumber, {
              phase: "pr_review",
              currentStep: `PR #${pr.number} — Gate B passed, pushing resolved branch`,
            });
            await commitAndPush(
              wt.worktreePath,
              pr.headRefName,
              `fix(#${issueNumber}): resolve merge conflicts with ${repoConfig.defaultBranch || "main"}`
            );
          }
        } else if (ci.state === "FAILURE") {
          const ciLogs = await ciFailureExcerpt(repoConfig, pr.headRefOid);
          if (ci.failedChecks.length > 0) {
            lessonsStore?.addLesson(repoFull, {
              source: "ci_failure",
              rule: `CI failed on PR #${pr.number} after Gate A (${ci.failedChecks.join(", ")})${(() => {
                const line = String(ciLogs || "").split("\n").find((l) => /AssertionError|^\s*FAIL\s|error TS\d+|Error:/.test(l));
                return line ? `: ${line.trim().slice(0, 240)}` : "";
              })()}`,
              issueNumber,
            });
          }
          // A CI failure already known to happen on main: wait for main to change instead of fixing it here.
          if (saved?.ciFailsOnMainSha) {
            const mainSha = await currentMainSha(config, repoConfig).catch(() => "");
            if (mainSha && mainSha === saved.ciFailsOnMainSha) {
              outcomes.push({ pr: pr.number, issue: issueNumber, action: "ci_fails_on_main" });
              continue;
            }
          }
          // Reproduce first: run the failing test files named in the CI log, in this worktree.
          // Diagnose before fixing (Foreman): a runner or network failure is not a code problem. Re-run the failed jobs
          // once for this commit instead of reproducing locally or asking an agent to "fix" it.
          // A cancelled run (a runner restart, a superseded or manually stopped run) says nothing about the code and
          // has no job log to diagnose: re-run it, at most twice for this commit, instead of blocking for a person.
          if (ciOnlyCancelled(ci.failedChecks)) {
            const prior = saved?.ciCancelRerun?.head === pr.headRefOid ? Number(saved.ciCancelRerun.count) || 0 : 0;
            if (prior < 2) {
              const reran = await rerunFailedRuns(repoConfig.owner, repoConfig.name, pr.headRefOid, { conclusion: "cancelled" }).catch(() => 0);
              if (reran > 0) {
                state.upsertItem(repoFull, issueNumber, { ciCancelRerun: { head: pr.headRefOid, count: prior + 1 } });
                outcomes.push({ pr: pr.number, issue: issueNumber, action: "ci_rerun_cancelled" });
                continue;
              }
            }
          }
          if (CI_INFRA_FAILURE.test(ciLogs) && saved?.ciRerunHead !== pr.headRefOid) {
            const reran = await rerunFailedRuns(repoConfig.owner, repoConfig.name, pr.headRefOid).catch(() => 0);
            state.upsertItem(repoFull, issueNumber, { ciRerunHead: pr.headRefOid });
            if (reran > 0) {
              outcomes.push({ pr: pr.number, issue: issueNumber, action: "ci_rerun_infra" });
              continue;
            }
          }
          const repro = await reproduceCiFailure({ config, repoConfig, wt, ciLogs });
          if (repro.reproduced) {
            // Does the same test fail on the latest main? Then this change did not cause it.
            const onMain = await reproduceOnMain({ config, repoConfig, files: repro.files, reproduce: reproduceCiFailure }).catch(() => null);
            if (onMain?.reproduced) {
              if (saved?.ciFailsOnMainSha !== onMain.sha) {
                const base = repoConfig.defaultBranch || "main";
                await commentOnIssue(
                  repoConfig.owner,
                  repoConfig.name,
                  issueNumber,
                  `CI on PR #${pr.number} fails in \`${repro.command}\`, and the same test also fails on the latest \`${base}\` (${onMain.sha.slice(0, 9)}), so this change did not cause it. The factory is not spending fix attempts on it and checks again when \`${base}\` changes.`
                ).catch(() => {});
                state.upsertItem(repoFull, issueNumber, { ciFailsOnMainSha: onMain.sha });
                // One top-priority issue to fix main first (titles are de-duplicated by createIssue).
                await createIssue(repoConfig.owner, repoConfig.name, {
                  title: `Main is broken: ${String(repro.command || "a CI test").slice(0, 120)}`,
                  body: `The latest \`${repoConfig.defaultBranch || "main"}\` (${onMain.sha.slice(0, 9)}) fails \`${repro.command}\`, so every PR's CI fails it too (found on PR #${pr.number}).\n\n## Acceptance criteria\n- [ ] \`${repro.command}\` passes on \`${repoConfig.defaultBranch || "main"}\`\n- [ ] The cause is fixed, not the test weakened`,
                  labels: ["bug", "priority:P0", config.labels.queued],
                }).catch(() => {});
              }
              outcomes.push({ pr: pr.number, issue: issueNumber, action: "ci_fails_on_main" });
              continue;
            }
          }
          // Not reproducible here: probably a flaky test. Re-run CI once for this commit before fixing anything.
          if (!repro.reproduced && saved?.ciRerunHead !== pr.headRefOid) {
            const reran = await rerunFailedRuns(repoConfig.owner, repoConfig.name, pr.headRefOid).catch(() => 0);
            state.upsertItem(repoFull, issueNumber, { ciRerunHead: pr.headRefOid });
            if (reran > 0) {
              recordFlaky(config, repoFull, { pr: pr.number, files: repro.files || [], checks: ci.failedChecks || [] });
              outcomes.push({ pr: pr.number, issue: issueNumber, action: "ci_rerun_flaky" });
              continue;
            }
          }
          if (!repro.reproduced && !/```/.test(ciLogs)) {
            // Nothing to go on (no CI log, no local failure): ask a human now instead of guessing 3 times.
            const reason = `Factory PR #${pr.number}: CI failed (${ci.failedChecks.join(", ") || "checks failing"}) but no job log is available and the failure does not reproduce locally${repro.command ? ` (\`${repro.command}\` passes)` : ""}. Marking \`${config.labels.blocked}\` for human review.`;
            await editIssueLabels(repoConfig.owner, repoConfig.name, issueNumber, { add: [config.labels.blocked], remove: [config.labels.inProgress] }).catch(() => {});
            await commentOnIssue(repoConfig.owner, repoConfig.name, issueNumber, reason).catch(() => {});
            state.upsertItem(repoFull, issueNumber, { stage: "blocked", shepherdRetries: retries, reason });
            outcomes.push({ pr: pr.number, issue: issueNumber, action: "ci_unreproducible" });
            continue;
          }
          const failureDetails = [
            `Failed checks:\n${ci.failedChecks.join("\n")}`,
            ciLogs ? `\n## CI failure (from the job logs)\n${ciLogs}` : "",
            repro.command
              ? repro.reproduced
                ? `\n## Reproduced locally\n\`${repro.command}\` fails here too:\n\`\`\`\n${repro.summary}\n\`\`\`\nMake this command pass; it is re-run before your fix is pushed.`
                : `\n## Local reproduction\n\`${repro.command}\` passes here, so the failure may depend on the CI environment; fix the cause shown in the CI log.`
              : "",
            failureContext(`${ciLogs || ""}\n${repro.summary || ""}`),
          ].join("\n");
          const prompt = renderPrompt("fixer", {
            PROJECT_RULES: projectRules({ repoConfig, stateFile: config.runtime.stateFile, worktreePath: wt.worktreePath }),
            ISSUE_NUMBER: issueNumber,
            ISSUE_TITLE: saved?.title || prSummary.title,
            FAILURE_STAGE: "GitHub Actions CI",
            FAILURE_DETAILS: failureDetails,
            ISSUE_BODY: researchContext(saved?.body || "", saved),
          });
          const res = await invokeAgent({
            config,
            state,
            logger: prLogger,
            role: "fixer",
            tier: "fast",
            prompt,
            worktreePath: wt.worktreePath,
            baseRepoPath: wt.basePath,
            readOnly: false,
          });
          if (res.rateLimited) {
            outcomes.push({ pr: pr.number, issue: issueNumber, action: "rate_limited" });
            continue;
          }
          if (repro.reproduced) {
            // The fix must make the reproduced failure pass before anything else is checked or pushed.
            const recheck = await reproduceCiFailure({ config, repoConfig, wt, ciLogs, files: repro.files });
            if (recheck.reproduced) {
              state.upsertItem(repoFull, issueNumber, { shepherdRetries: retries, lastCiRepro: recheck.summary.slice(-1500) });
              outcomes.push({ pr: pr.number, issue: issueNumber, action: "ci_fix_still_failing" });
              continue;
            }
          }
          updateIssuePipeline(repoFull, issueNumber, {
            phase: "pr_gate_b",
            prFixTriggered: true,
            currentStep: `PR #${pr.number} — running Gate A after CI fix`,
          });
          const diff = await getDiffSummary(wt.worktreePath, repoConfig.defaultBranch);
          const gateA = await runGateA({
            config,
            repoConfig,
            issue: { number: issueNumber, labels: saved?.labels ?? [] },
            worktreePath: wt.worktreePath,
            baseRepoPath: wt.basePath,
            changedFiles: diff.changedFiles,
            logger: prLogger,
          });
          if (gateA.passed) {
            updateIssuePipeline(repoFull, issueNumber, {
              phase: "pr_gate_b",
              currentStep: `PR #${pr.number} — running Gate B (Independent Verifier) on CI fix`,
            });
            const gateB = await runGateB({
              config,
              repoConfig,
              state,
              logger,
              issue: {
                number: issueNumber,
                title: saved?.title || prSummary.title || `Issue #${issueNumber}`,
                body: saved?.body || "",
                labels: saved?.labels ?? [],
              },
              gateA,
              diffSummary: diff,
              worktreePath: wt.worktreePath,
              baseRepoPath: wt.basePath,
              implementerDriver: res.driver || null,
            });
            if (gateB.rateLimited) {
              outcomes.push({ pr: pr.number, issue: issueNumber, action: "rate_limited" });
              continue;
            }
            if (!gateB.passed) {
              logger.warn("shepherd_gate_b_rejected", {
                repo: repoFull,
                pr: pr.number,
                issue: issueNumber,
                summary: gateB.verdict?.summary?.slice(0, 240) || "Gate B rejected CI fix",
              });
              state.upsertItem(repoFull, issueNumber, { shepherdRetries: retries });
              outcomes.push({ pr: pr.number, issue: issueNumber, action: "shepherd_gate_b_failed" });
              continue;
            }
            updateIssuePipeline(repoFull, issueNumber, {
              phase: "pr_review",
              currentStep: `PR #${pr.number} — Gate B passed, pushing verified CI fix`,
            });
            await commitAndPush(
              wt.worktreePath,
              pr.headRefName,
              `fix(#${issueNumber}): resolve CI check failures`
            );
          }
        }

        state.upsertItem(repoFull, issueNumber, { shepherdRetries: retries });
        // Fixes are pushed only after Gate A (with the Bugbot rules) and Gate B pass: mark the new head.
        await postBugbotStatus({
          repoConfig,
          worktreePath: wt.worktreePath,
          stateFile: config.runtime.stateFile,
          setStatus: setCommitStatus,
          runGit: (args) => runCmdOrThrow("git", args, { timeoutMs: 15_000 }),
        });
        outcomes.push({ pr: pr.number, issue: issueNumber, action: "updated_pr" });
      } finally {
        await removeIssueWorktree(wt.basePath, wt.worktreePath);
      }
      continue;
    }

    // 2. CI is green and review threads are clear. Devin must have reviewed this
    // commit and left no comments before merge or deploy.
    if (ci.state === "SUCCESS" && prBound) {
      state.markStage(repoFull, issueNumber, "ciGreenAt");
      // Measure where CI time went (runner queue vs running), once per commit, for the lead-time view.
      if (saved?.ciTiming?.sha !== pr.headRefOid) {
        const timing = await fetchCiTiming(repoConfig.owner, repoConfig.name, pr.headRefOid).catch(() => null);
        if (timing) {
          state.upsertItem(repoFull, issueNumber, { ciTiming: { sha: pr.headRefOid, ...timing } });
          prLogger?.info?.("ci_timing", { pr: pr.number, job: timing.job, queueMin: Math.round(timing.queueMs / 60_000), runMin: Math.round(timing.runMs / 60_000) });
        }
      }
    }
    // The Devin review below runs while CI is still pending, so both proceed in parallel.
    const devinAssessment = assessDevinReview({ pr, saved });
    if (
      devinAssessment.status === "clear" &&
      issueNumber &&
      (saved?.devinReview?.headOid !== pr.headRefOid || !saved?.devinReview?.cleared)
    ) {
      const cleared = { headOid: pr.headRefOid, cleared: true, commentCount: 0, pending: false, comments: [] };
      state.upsertItem(repoFull, issueNumber, { devinReview: cleared });
      if (saved) saved.devinReview = cleared;
    }
    if (devinAssessment.status !== "clear") {
      if (!issueNumber) {
        outcomes.push({ pr: pr.number, issue: issueNumber, action: "devin_review_pending" });
        continue;
      }
      const review = await runDevinPullRequestReview({
        config,
        repoConfig,
        state,
        logger: prLogger,
        pr,
        issueNumber,
        saved,
      });
      if (review.rateLimited) {
        outcomes.push({ pr: pr.number, issue: issueNumber, action: "rate_limited" });
        continue;
      }
      if (!review.ok) {
        // Reviewer time limit: once CI is green (threads were cleared above), wait at most FACTORY_REVIEW_WAIT_MAX_MIN
        // (30) minutes for the Devin review before continuing; Gate B already reviewed this exact change. 0 = wait forever.
        const greenAt = Date.parse(state.getItem(repoFull, issueNumber)?.timeline?.ciGreenAt || "");
        const waitedMin = Number.isFinite(greenAt) ? (Date.now() - greenAt) / 60_000 : 0;
        const limitMin = Number(process.env.FACTORY_REVIEW_WAIT_MAX_MIN ?? 30);
        if (!(ci.state === "SUCCESS" && limitMin > 0 && waitedMin >= limitMin)) {
          // CLI skipped/unhealthy: keep waiting for GitHub Devin status (or a healthy CLI). Do not
          // rewrite pending every minute — that hid a clear StatusContext and blocked merges (#1231).
          if (!review.skipped) {
            state.upsertItem(repoFull, issueNumber, {
              devinReview: { headOid: pr.headRefOid, cleared: false, commentCount: 0, pending: true, comments: [] },
            });
          }
          outcomes.push({ pr: pr.number, issue: issueNumber, action: "devin_review_pending" });
          continue;
        }
        prLogger?.info?.("devin_review_wait_limit", { pr: pr.number, waitedMin: Math.round(waitedMin), limitMin });
        if (saved?.devinReviewSkippedHead !== pr.headRefOid) {
          state.upsertItem(repoFull, issueNumber, { devinReviewSkippedHead: pr.headRefOid });
          await commentOnIssue(repoConfig.owner, repoConfig.name, issueNumber, `Devin review did not report on PR #${pr.number} within ${limitMin} minutes of green CI. The independent Gate B review already passed for this exact change, so the factory continues under the merge policy.`).catch(() => {});
        }
        review.comments = [];
      }
      if (review.comments.length > 0) {
        try {
          await postPullRequestReview(repoConfig.owner, repoConfig.name, pr.number, {
            commitId: pr.headRefOid,
            body: "Devin review found comments that must be resolved before merge.",
            comments: review.comments,
            event: "COMMENT",
          });
        } catch (err) {
          logger?.warn("devin_review_post_failed", {
            repo: repoFull,
            pr: pr.number,
            error: err instanceof Error ? err.message : String(err),
          });
          await commentOnIssue(
            repoConfig.owner,
            repoConfig.name,
            issueNumber,
            `Devin review on PR #${pr.number} left comments:\n\n${review.comments
              .map((comment) => `- \`${comment.path}:${comment.line ?? "?"}\` ${comment.body}`)
              .join("\n")}`
          ).catch(() => {});
        }
        state.upsertItem(repoFull, issueNumber, {
          devinReview: {
            headOid: pr.headRefOid,
            cleared: false,
            commentCount: review.comments.length,
            pending: false,
            comments: review.comments,
          },
        });
        outcomes.push({
          pr: pr.number,
          issue: issueNumber,
          action: "devin_review_comments",
          comments: review.comments.length,
        });
        continue;
      }
      const cleared = { headOid: pr.headRefOid, cleared: true, commentCount: 0, pending: false, comments: [] };
      state.upsertItem(repoFull, issueNumber, { devinReview: cleared });
      if (saved) saved.devinReview = cleared;
    }

    if (prBound) state.markStage(repoFull, issueNumber, "reviewClearAt");
    const verifierPassed =
      prBound &&
      (Boolean(saved?.verifierPassed) ||
        (Boolean(saved?.gateAResults?.passed) && pr.headRefName?.startsWith("factory/issue-")));
    // Judge the PR as it is on GitHub now; the stored file list predates later fix commits.
    const { changedFiles, linesChanged, fileListTruncated } = livePrChangeSet(pr, saved);
    // The repository's own overrides (repoConfig.mergePolicy) apply on top of the global policy.
    const mergePolicy = effectiveMergePolicy(config.mergePolicy, repoConfig);
    let decision = evaluateMergePolicy({
      mergePolicy,
      repoConfig,
      issueLabels: saved?.labels ?? [],
      changedFiles,
      linesChanged,
      ciGreen: true,
      verifierPassed,
      unresolvedThreads: 0,
      devinReviewClear: true,
    });
    // A truncated file list only matters when the policy checks paths (auto-all-verified does not).
    if (decision.action === "auto_merge" && fileListTruncated && mergePolicy.mode !== "auto-all-verified") {
      decision = { action: "park_for_human", autoMerge: false, reasons: ["pr_file_list_truncated"] };
    }

    if (ci.state === "PENDING") {
      // Review is already done. When branch protection is holding the PR (BLOCKED, so required
      // checks are enforced by GitHub) and policy allows merging, let GitHub merge it the moment
      // checks pass instead of waiting for the next shepherd pass.
      let action = "ci_pending";
      if (decision.action === "auto_merge" && pr.mergeStateStatus === "BLOCKED" && !pr.autoMergeRequest) {
        try {
          await enablePrAutoMerge(repoConfig.owner, repoConfig.name, pr.number, {
            method: config.mergePolicy.mergeMethod,
          });
          action = "auto_merge_enabled";
          logger.info("shepherd_pr_auto_merge_enabled", { repo: repoFull, pr: pr.number, issue: issueNumber });
        } catch (err) {
          logger.warn("shepherd_pr_auto_merge_unavailable", {
            repo: repoFull,
            pr: pr.number,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      outcomes.push({ pr: pr.number, issue: issueNumber, action });
      continue;
    }

    if (decision.action === "wait") {
      logger.info("shepherd_pr_waiting", {
        repo: repoFull,
        pr: pr.number,
        issue: issueNumber,
        reasons: decision.reasons,
      });
      outcomes.push({
        pr: pr.number,
        issue: issueNumber,
        action: "waiting",
        reasons: decision.reasons,
      });
      continue;
    }

    if (decision.action === "auto_merge") {
      // Semantic Merge-Queue Pre-Merge Update: if PR is BEHIND base branch, update branch and wait for fresh green CI
      if (
        pr.mergeStateStatus === "BEHIND" &&
        process.env.FACTORY_MERGE_QUEUE_UPDATE_BEHIND !== "false"
      ) {
        try {
          await updatePrBranch(repoConfig.owner, repoConfig.name, pr.number);
          logger.info("shepherd_pr_updated_branch", {
            repo: repoFull,
            pr: pr.number,
            issue: issueNumber,
            mergeStateStatus: pr.mergeStateStatus,
          });
          outcomes.push({ pr: pr.number, issue: issueNumber, action: "updated_branch_for_ci" });
          continue;
        } catch (err) {
          logger.warn("shepherd_pr_update_branch_failed", {
            repo: repoFull,
            pr: pr.number,
            issue: issueNumber,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      const mergeRes = await mergePullRequest(repoConfig.owner, repoConfig.name, pr.number, {
        method: config.mergePolicy.mergeMethod,
        deleteBranch: config.mergePolicy.deleteBranch,
        queue: Boolean(repoConfig.mergeQueue),
      });
      // In the merge queue: GitHub merges it once it passes on top of main; the merge is picked up below.
      if (mergeRes?.queued && issueNumber) {
        state.upsertItem(repoFull, issueNumber, { stage: "merge_queued", prNumber: pr.number });
        outcomes.push({ pr: pr.number, issue: issueNumber, action: "merge_queued" });
        continue;
      }
      if (issueNumber) {
        await editIssueLabels(repoConfig.owner, repoConfig.name, issueNumber, {
          remove: [config.labels.inProgress, config.labels.readyForReview],
        });
        state.upsertItem(repoFull, issueNumber, {
          stage: "merged",
          prNumber: pr.number,
          mergedAt: new Date().toISOString(),
        });
        state.markStage(repoFull, issueNumber, "mergedAt");
        recordMergeOutcome(state, repoFull, issueNumber, new Date().toISOString());
        await closeSameTitleDuplicates({ repoConfig, issueNumber, prNumber: pr.number, title: state.getItem(repoFull, issueNumber)?.title || pr.title || "" }).catch(() => {});
      }
      logger.info("shepherd_pr_auto_merged", { repo: repoFull, pr: pr.number, issue: issueNumber });
      outcomes.push({ pr: pr.number, issue: issueNumber, action: "auto_merged" });
    } else if (decision.action === "park_for_human") {
      if (issueNumber && saved?.stage !== "ready_for_review") {
        await editIssueLabels(repoConfig.owner, repoConfig.name, issueNumber, {
          add: [config.labels.readyForReview],
          remove: [config.labels.inProgress],
        });
        await commentOnIssue(
          repoConfig.owner,
          repoConfig.name,
          issueNumber,
          `PR #${pr.number} passed Gate A, Independent Verification, CI, and PR review threads.\n\nParked at \`${config.labels.readyForReview}\` for human merge (${decision.reasons.join(", ")}).`
        );
        state.upsertItem(repoFull, issueNumber, { stage: "ready_for_review", prNumber: pr.number });
      }
      outcomes.push({
        pr: pr.number,
        issue: issueNumber,
        action: "ready_for_review",
        reasons: decision.reasons,
      });
    }
    } finally {
      inFlightPrPilotKeys.delete(prKey);
    }
  }

  // A single-PR pass (durable PR Pilot) ends here: after-merge follow-up and the other per-pass work belong to the
  // regular pass and the after-merge workflow.
  if (onlyPrs) return outcomes;
  // 3. Follow up merged PRs (deploy, canary, after-deploy checks); issues owned by a durable after-merge run are skipped.
  await followUpAfterMerge({ config, repoConfig, state, logger, openPrs, outcomes, skipDurable: durableReady() });

  syncPipelinesWithTrackedItems(state.listItems?.() || []);
  await runDuePostDeployChecks({ config, repoConfig, state, logger }).catch((err) =>
    logger.warn("post_deploy_checks_failed", { error: err instanceof Error ? err.message : String(err) })
  );
  await checkPostMergeQuality({ config, repoConfig, state, logger }).catch((err) =>
    logger.warn("eval_post_merge_check_failed", { repo: repoFull, error: err instanceof Error ? err.message : String(err) })
  );
  return outcomes;
}

export function recordMergeOutcome(state, repoFull, issueNumber, mergedAt) {
  const readyAt = Date.parse(state.getItem(repoFull, issueNumber)?.timeline?.prReadyAt || "");
  setOutcome(state, repoFull, issueNumber, "merged", {
    mergedAt,
    timeToMergeMs: Number.isFinite(readyAt) ? Math.max(0, Date.parse(mergedAt) - readyAt) : null,
  });
}

const lastPostMergeCheck = new Map();

/** Every few hours: mark reverted attempts and follow-up fixes from recently merged PRs. */
async function checkPostMergeQuality({ config, repoConfig, state, logger }) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const everyMs = (Number(process.env.FACTORY_POST_MERGE_CHECK_HOURS) || 6) * 3_600_000;
  if (Date.now() - (lastPostMergeCheck.get(repoFull) || 0) < everyMs) return;
  lastPostMergeCheck.set(repoFull, Date.now());
  const mergedPrs = await listRecentlyMergedPrs(repoConfig.owner, repoConfig.name);
  const updates = applyPostMergeSignals(state, repoFull, mergedPrs);
  if (updates.length > 0) logger.info("eval_post_merge_signals", { repo: repoFull, updates: updates.length });
  // Reverts and follow-up fixes are lessons too: what had to be undone or patched after merging.
  const lessons = config?.runtime?.stateFile ? new LessonsAndEvalsStore(path.join(path.dirname(config.runtime.stateFile), "lessons.json")) : null;
  const titleOf = (n) => mergedPrs.find((p) => p.number === n)?.title || "";
  for (const u of updates) {
    if (u.reverted) lessons?.addLesson(repoFull, { source: "revert", rule: `The change for #${u.issueNumber} was reverted by PR #${u.revertedBy}: ${titleOf(u.revertedBy)}`.slice(0, 400), issueNumber: u.issueNumber });
    for (const n of u.followUpPrs || []) lessons?.addLesson(repoFull, { source: "follow_up", rule: `The change for #${u.issueNumber} needed follow-up fix PR #${n}: ${titleOf(n)}`.slice(0, 400), issueNumber: u.issueNumber });
  }
}

/** CI failure excerpts for a commit, with the test-failure summary pulled out of long job logs. */
async function ciFailureExcerpt(repoConfig, headSha) {
  return fetchFailedRunLogs(repoConfig.owner, repoConfig.name, headSha, { extract: (text) => extractFailureSummary(text, 6000) });
}

const TEST_FILE_RE = /\b((?:packages|apps|src|services|workers|lib|test|tests)\/[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?)\b/g;

/** Test files named on failure lines of a CI log (FAIL / × / AssertionError lines). */
export function failingTestFilesFromLog(text) {
  const files = new Set();
  for (const line of String(text || "").split("\n")) {
    if (!/^\s*(?:FAIL|×|✗|✖)\s|AssertionError|\bError:/.test(line)) continue;
    for (const m of line.matchAll(TEST_FILE_RE)) files.add(m[1]);
  }
  return [...files].slice(0, 5);
}

/**
 * Run the failing test files from the CI log in the PR worktree (repo `ciReproCmd`, else
 * `evalVerifyCmd`, else `vp test {files}`). Reproduced = the command fails here too.
 */
export async function reproduceCiFailure({ config, repoConfig, wt, ciLogs, files = null, runner = runInSandbox }) {
  const targets = files || failingTestFilesFromLog(ciLogs);
  if (targets.length === 0) return { reproduced: false, command: "", files: [], summary: "" };
  const quoted = targets.map((f) => `'${f.replace(/'/g, "'\\''")}'`).join(" ");
  const command = String(repoConfig.ciReproCmd || repoConfig.evalVerifyCmd || "vp test {files}").replaceAll("{files}", quoted);
  const res = await runner({
    runtime: config.runtime,
    worktreePath: wt.worktreePath,
    baseRepoPath: wt.basePath,
    shellCmd: [repoConfig.installCmd ? `(${repoConfig.installCmd})` : "", command].filter(Boolean).join(" && "),
    timeoutMs: (Number(repoConfig.ciReproTimeoutMin) || 20) * 60_000,
  });
  const reproduced = res.code !== 0;
  return { reproduced, command, files: targets, summary: reproduced ? extractFailureSummary(`${res.stdout || ""}\n${res.stderr || ""}`, 4000) : "" };
}

/** Close a conflicted PR (deleting its branch) and queue the issue to be rebuilt on the latest main. */
async function rebuildPrOnFreshMain({ config, repoConfig, state, repoFull, issueNumber, pr, logger }) {
  const base = repoConfig.defaultBranch || "main";
  // The pull request's branch is deleted so the rebuild can start clean under the same name. Its work is kept first,
  // under a branch of its own: it passed the checks and the review, and the rebuild ports it instead of writing it
  // again. Deleting it used to throw that work away.
  const kept = pr.headRefOid
    ? await keepCommitOnBranch(repoConfig.owner, repoConfig.name, archiveBranchName(issueNumber, pr.number), pr.headRefOid).catch((err) => {
        logger?.warn("rebuild_archive_failed", { pr: pr.number, error: err instanceof Error ? err.message : String(err) });
        return null;
      })
    : null;
  const note = `Closing PR #${pr.number}: it conflicts with \`${base}\` and patching the conflicts did not work. The factory is rebuilding issue #${issueNumber} on the latest \`${base}\` and will open a fresh PR.${
    kept ? `\n\nThe work from PR #${pr.number} is kept on branch [\`${kept.branch}\`](${kept.url}) and the rebuild starts from it.` : ""
  }`;
  // Without a kept copy the branch stays: a conflicting branch is better than no work.
  await closePullRequest(repoConfig.owner, repoConfig.name, pr.number, note, { deleteBranch: Boolean(kept) }).catch((err) =>
    logger?.warn("rebuild_close_pr_failed", { pr: pr.number, error: err instanceof Error ? err.message : String(err) })
  );
  const saved = state.getItem(repoFull, issueNumber);
  if (saved?.worktreePath) {
    await removeIssueWorktree(path.join(config.runtime.reposDir, repoConfig.name), saved.worktreePath, { force: true }).catch(() => {});
  }
  state.resetItem(repoFull, issueNumber);
  // The card PR Pilot was working on goes with the pull request: an issue with a card is not started again.
  finishIssuePipeline(repoFull, issueNumber);
  state.upsertItem(repoFull, issueNumber, {
    repo: repoFull,
    issueNumber,
    stage: "queued",
    rebuiltFromPr: pr.number,
    title: saved?.title || "",
    ...(kept ? { previousWork: { branch: kept.branch, sha: kept.sha, pr: pr.number } } : {}),
    ...(saved?.failures ? { failures: saved.failures } : {}),
  });
  await editIssueLabels(repoConfig.owner, repoConfig.name, issueNumber, {
    add: [config.labels.queued],
    remove: [config.labels.inProgress, config.labels.blocked],
  }).catch(() => {});
  await commentOnIssue(repoConfig.owner, repoConfig.name, issueNumber, note).catch(() => {});
  logger?.info("shepherd_rebuild_on_main", { repo: repoFull, issue: issueNumber, closedPr: pr.number });
}

/**
 * After-deploy acceptance criteria (live measurements and the like) become one issue for the owner once
 * the change is live; it carries needs-owner-approval so the factory does not try to implement it.
 */
export async function openPostDeployCheck({ config, repoConfig, state, item, logger = null, autoAt = null }) {
  const checks = Array.isArray(item?.deferredChecks) ? item.deferredChecks.filter((c) => c?.criterion) : [];
  if (checks.length === 0 || item.postDeployIssue) return null;
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const first = checks[0].criterion.replace(/\s+/g, " ").slice(0, 90);
  const created = await createIssue(repoConfig.owner, repoConfig.name, {
    title: `Post-deploy check for #${item.issueNumber}: ${first}${checks.length > 1 ? ` (+${checks.length - 1})` : ""}`,
    body: [
      `PR #${item.prNumber} for #${item.issueNumber} is deployed. These acceptance criteria need the live system, so the factory could not check them before merge:`,
      "",
      ...checks.map((c) => `- [ ] ${c.criterion}${c.evidence ? `\n  - ${c.evidence.replace(/\s+/g, " ").slice(0, 300)}` : ""}`),
      "",
      autoAt
        ? `The factory measures these automatically after ${new Date(autoAt).toUTCString()} and posts the results here; this issue closes itself if they all pass. Anything it cannot measure (for example a missing test tenant) is left for you.`
        : "Measure or verify them, note the results here, and close this issue.",
    ].join("\n"),
    labels: [config.labels.needsApproval],
  });
  state.upsertItem(repoFull, item.issueNumber, { postDeployIssue: created.number });
  await commentOnIssue(repoConfig.owner, repoConfig.name, item.issueNumber, `Opened #${created.number} for the after-deploy checks (they need the live system).`).catch(() => {});
  logger?.info?.("post_deploy_check_opened", { issue: item.issueNumber, followUp: created.number });
  return created;
}

/** CI log signs of a runner or network failure rather than a code failure. */
export const CI_INFRA_FAILURE = /runner has received a shutdown signal|lost communication with the server|No space left on device|The operation was canceled|exit code 143|ECONNRESET|ETIMEDOUT|EAI_AGAIN|Could not resolve host|503 Service Unavailable|502 Bad Gateway|API rate limit exceeded/i;

/**
 * What the research agents wrote for this issue, for the agents that fix its pull request: the task brief (the
 * definition of done) and, after a block, the unblock plan. Added to the text they already receive.
 */
export function researchContext(text, item) {
  const parts = [String(text || "")];
  const brief = item?.taskBrief?.markdown;
  if (brief && !parts[0].includes(brief.slice(0, 60))) parts.push(brief);
  if (item?.retryPlan) parts.push(`## Plan from the research agent after the last block (follow it)\n${String(item.retryPlan).slice(0, 4000)}`);
  return parts.filter(Boolean).join("\n\n");
}

/** True when every failing check was cancelled (none actually failed). */
export function ciOnlyCancelled(failedChecks = []) {
  return failedChecks.length > 0 && failedChecks.every((c) => /:\s*CANCELLED$/i.test(String(c)));
}

/** Suspected flaky tests (CI failed, local re-run passed), kept next to the state for review. */
function recordFlaky(config, repoFull, entry) {
  if (!config?.runtime?.stateFile) return;
  const file = path.join(path.dirname(config.runtime.stateFile), "flaky-tests.json");
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // first entry
  }
  data[repoFull] = [...(data[repoFull] || []), { ...entry, at: new Date().toISOString() }].slice(-50);
  writeJsonAtomic(file, data);
}

/**
 * A merged PR implements its issue; open issues with exactly the same title are the same work (e.g. "[Scale]"
 * copies on an epic): close them with a link, so the original is not left blocked or rebuilt.
 */
export async function closeSameTitleDuplicates({ repoConfig, issueNumber, prNumber, title, fetchOpen = fetchOpenIssues, close = closeIssue }) {
  const norm = (t) => String(t || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!norm(title) || !prNumber) return [];
  const open = await fetchOpen(repoConfig.owner, repoConfig.name, 500).catch(() => []);
  const dups = open.filter((i) => i.number !== issueNumber && norm(i.title) === norm(title));
  for (const d of dups) {
    await close(repoConfig.owner, repoConfig.name, d.number, `Implemented by PR #${prNumber} (for #${issueNumber}), which has the same title: closing this duplicate. Reopen it if it is different work.`).catch(() => {});
  }
  return dups.map((d) => d.number);
}

/**
 * Follow up merged PRs: deploy status, transient reruns, remediation issues, live canary probes, rollback dispatch,
 * the verification comment and after-deploy scheduling. PR Pilot calls it every pass; the durable after-merge
 * workflow calls it for one issue at a time (`onlyIssues`), and PR Pilot then skips that issue (`skipDurable`).
 */
export async function followUpAfterMerge({ config, repoConfig, state, logger, openPrs = null, outcomes = [], onlyIssues = null, skipDurable = false }) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const lessonsStore = config?.runtime?.stateFile
    ? new LessonsAndEvalsStore(path.join(path.dirname(config.runtime.stateFile), "lessons.json"))
    : null;
  openPrs ??= await listOpenFactoryPrs(repoConfig.owner, repoConfig.name);
  // 3. Detect human-merged PRs and follow up on post-merge deployment status before moving on
  const openPrNumbers = new Set(openPrs.map((p) => p.number));
  const repoItems = state.listItems().filter((it) => it.repo === repoFull);

  for (const item of repoItems) {
    if (onlyIssues && !onlyIssues.has(item.issueNumber)) continue;
    if (skipDurable && item.durableAfterMerge) continue;
    if (
      // Blocked PRs too: when the owner merges or closes one, it must stop counting as open work.
      (item.stage === "pr_open" || item.stage === "ready_for_review" || item.stage === "blocked" || item.stage === "merge_queued") &&
      item.prNumber &&
      !openPrNumbers.has(item.prNumber)
    ) {
      const pr = await fetchPrDetails(repoConfig.owner, repoConfig.name, item.prNumber).catch(() => null);
      if (pr?.state === "MERGED") {
        // Use GitHub's merge time: deploy runs started at merge must not be filtered out just
        // because this pass noticed the merge later.
        const mergedAt = pr.mergedAt || new Date().toISOString();
        state.upsertItem(repoFull, item.issueNumber, { stage: "merged", mergedAt });
        state.markStage(repoFull, item.issueNumber, "mergedAt", mergedAt);
        recordMergeOutcome(state, repoFull, item.issueNumber, mergedAt);
        await closeSameTitleDuplicates({ repoConfig, issueNumber: item.issueNumber, prNumber: item.prNumber, title: item.title || "" }).catch(() => {});
        item.stage = "merged";
        item.mergedAt = mergedAt;
      } else if (pr?.state === "CLOSED") {
        state.upsertItem(repoFull, item.issueNumber, { stage: "pr_closed", closedAt: pr.closedAt || new Date().toISOString() });
        outcomes.push({ pr: item.prNumber, issue: item.issueNumber, action: "pr_closed" });
        logger.info("shepherd_pr_closed_unmerged", { repo: repoFull, issue: item.issueNumber, pr: item.prNumber });
        updateAttempt(state, repoFull, item.issueNumber, (a) => {
          if (a.outcome === "pr_open") Object.assign(a, { outcome: "closed_unmerged", closedAt: pr.closedAt || new Date().toISOString() });
        });
      }
    }
  }

  // "monitoring_deploy" is included: a process that died during the canary left the item there, and nothing else
  // looks at that stage, so it held a slot and its dependents for good.
  const awaitingDeploy = repoItems.filter(isAwaitingDeployCheck);
  if (awaitingDeploy.length > 0) {
    // A failed read is not "this repository has no deploy workflow": that would end the item as deploy_skipped,
    // with no canary and no rollback. Leave everything as it is and look again on the next pass.
    const deployRuns = await fetchRecentDeployRuns(
      repoConfig.owner,
      repoConfig.name,
      repoConfig.defaultBranch || "main"
    ).catch((err) => {
      logger.warn("shepherd_deploy_runs_unavailable", { repo: repoFull, error: String(err?.message || err).slice(0, 200) });
      return null;
    });

    for (const item of deployRuns ? [] : awaitingDeploy) {
      outcomes.push({ pr: item.prNumber, issue: item.issueNumber, action: "deploy_pending" });
    }
    for (const item of deployRuns ? awaitingDeploy : []) {
      const deploy = evaluateDeployStatus({
        mergedAt: item.mergedAt || item.updatedAt,
        deployRuns,
      });
      logger.info("shepherd_deploy_check", {
        repo: repoFull,
        issue: item.issueNumber,
        pr: item.prNumber,
        status: deploy.status,
        runCount: deploy.runs.length,
      });

      if (deploy.status === "pending") {
        const waitedMin = (Date.now() - Date.parse(item.mergedAt || item.updatedAt || "")) / 60_000;
        const limitMin = Number(process.env.FACTORY_DEPLOY_WAIT_TIMEOUT_MIN) || 180;
        // No deploy started at all (a path-filtered deploy): release the slot after FACTORY_NO_DEPLOY_RELEASE_MIN (15),
        // not the full wait for a deploy that started but has not finished.
        const noDeployMin = Number(process.env.FACTORY_NO_DEPLOY_RELEASE_MIN) || 15;
        if (Number.isFinite(waitedMin) && deploy.runs.length === 0 && waitedMin > Math.min(noDeployMin, limitMin)) {
          // No deploy ran for this merge at all (typically a path-filtered deploy): stop waiting quietly.
          state.upsertItem(repoFull, item.issueNumber, { stage: "deploy_skipped", deployTimedOutAt: new Date().toISOString() });
          logger.info("shepherd_deploy_skipped", { repo: repoFull, issue: item.issueNumber, pr: item.prNumber });
          outcomes.push({ pr: item.prNumber, issue: item.issueNumber, action: "deploy_skipped" });
        } else if (Number.isFinite(waitedMin) && waitedMin > limitMin) {
          // A deploy run started but never finished: stop waiting so the item no longer holds its area,
          // and tell the owner instead of polling forever.
          state.upsertItem(repoFull, item.issueNumber, { stage: "deploy_unverified", deployTimedOutAt: new Date().toISOString() });
          await commentOnIssue(
            repoConfig.owner,
            repoConfig.name,
            item.issueNumber,
            `### Deploy Not Verified (PR #${item.prNumber})\n\nNo completed deploy run was found within ${limitMin} minutes of the merge${
              deploy.runs.length > 0 ? ` (${deploy.runs.length} run(s) still in progress)` : ""
            }. The factory has stopped waiting; please check the deploy workflow.`
          ).catch(() => {});
          logger.warn("shepherd_deploy_timeout", { repo: repoFull, issue: item.issueNumber, pr: item.prNumber, waitedMin: Math.round(waitedMin) });
          outcomes.push({ pr: item.prNumber, issue: item.issueNumber, action: "deploy_timeout" });
        } else {
          outcomes.push({ pr: item.prNumber, issue: item.issueNumber, action: "deploy_pending" });
        }
      } else if (deploy.status === "no_workflow") {
        // Nothing deploys this repo: the merge is the end of the line, recorded honestly (not "deployed").
        state.upsertItem(repoFull, item.issueNumber, { stage: "deploy_skipped" });
        outcomes.push({ pr: item.prNumber, issue: item.issueNumber, action: "no_deploy_workflow" });
      } else if (deploy.status === "failed") {
        const links = deploy.failedRuns.map((r) => `- ${r.name}: ${r.htmlUrl}`).join("\n");
        const primaryFailed = deploy.failedRuns[0];
        const failedLogs = primaryFailed?.id
          ? await fetchRunFailedLogsById(repoConfig.owner, repoConfig.name, primaryFailed.id)
          : "";
        const classification = classifyDeployFailure(failedLogs);
        const rerunsDone = item.deployReruns ?? 0;

        logger.warn("shepherd_deploy_failed_classified", {
          repo: repoFull,
          issue: item.issueNumber,
          pr: item.prNumber,
          category: classification.category,
          reason: classification.reason,
          rerunsDone,
        });

        if (classification.category === "transient" && rerunsDone < 1 && primaryFailed?.id) {
          await rerunFailedWorkflow(repoConfig.owner, repoConfig.name, primaryFailed.id).catch(() => false);
          state.upsertItem(repoFull, item.issueNumber, {
            stage: "merged",
            deployReruns: rerunsDone + 1,
          });
          await commentOnIssue(
            repoConfig.owner,
            repoConfig.name,
            item.issueNumber,
            `### Transient Deploy Failure Detected — Auto-Rerunning (PR #${item.prNumber})\n\n${links}\n\n_Classified as \`transient\` (${classification.reason}). Triggered automatic workflow rerun (attempt ${rerunsDone + 1}/1)._`
          ).catch(() => {});
          outcomes.push({ pr: item.prNumber, issue: item.issueNumber, action: "deploy_rerun" });
        } else if (classification.category === "auth_or_quota") {
          const snippet = failedLogs ? `\n\n\`\`\`\n${failedLogs.slice(-1400)}\n\`\`\`` : "";
          await commentOnIssue(
            repoConfig.owner,
            repoConfig.name,
            item.issueNumber,
            `### Post-Merge Deployment Paused — Auth / Subscription / Quota Error (PR #${item.prNumber})\n\n${links}${snippet}\n\n_Factory paused without burning agent tokens until subscription/auth/quota issue is resolved._`
          ).catch(() => {});
          state.upsertItem(repoFull, item.issueNumber, {
            stage: "deploy_failed",
            reason: `Deploy paused (${classification.reason}): ${deploy.failedRuns.map((r) => r.name).join(", ")}`,
          });
          await sendFactoryAlert({
            event: "deploy_failed_paused",
            repo: repoFull,
            title: `Deploy paused after PR #${item.prNumber} (${classification.category})`,
            detail: `${classification.reason}: ${deploy.failedRuns.map((r) => r.name).join(", ")}`,
            url: deploy.failedRuns[0]?.htmlUrl || "",
            severity: "error",
            logger,
          });
          outcomes.push({ pr: item.prNumber, issue: item.issueNumber, action: "deploy_failed" });
        } else {
          // Code / config / migration deploy failure -> file a deduplicated P0 remediation issue with runner logs
          let fixIssueUrl = item.deployFixIssueUrl || null;
          let fixIssueNumber = item.deployFixIssueNumber || null;
          if (!fixIssueNumber) {
            const logBlock = failedLogs
              ? `\n\n## Failed Deploy / Runner Logs\n\`\`\`\n${failedLogs.slice(-3000)}\n\`\`\``
              : "";
            const fixBody = [
              `## Context`,
              `Post-merge deployment on \`${repoConfig.defaultBranch || "main"}\` failed right after merging PR #${item.prNumber} (issue #${item.issueNumber}).`,
              "",
              `## Failed Workflows`,
              links,
              logBlock,
              "",
              `## Acceptance criteria`,
              `- [ ] Root cause from the failed deploy/runner logs is fixed without weakening security or CI gates.`,
              `- [ ] All Gate A checks (typecheck, lint, format, tests) and Gate B-Sec pass.`,
              `- [ ] Post-merge deployment on \`main\` succeeds cleanly.`,
            ].join("\n");
            const createdFix = await createIssue(repoConfig.owner, repoConfig.name, {
              title: `[Deploy Fix] Repair failed deploy after PR #${item.prNumber}`,
              body: fixBody,
              // Queued, so it is built even when the pass that opened it does not get to start it itself (#1208 sat
              // unqueued for two days while #1136 stayed in deploy_failed).
              labels: ["priority:P0", "bug", config.labels.queued],
            }).catch(() => null);
            if (createdFix?.number) {
              fixIssueNumber = createdFix.number;
              fixIssueUrl = createdFix.url;
            }
          }
          await commentOnIssue(
            repoConfig.owner,
            repoConfig.name,
            item.issueNumber,
            `### Post-Merge Deployment Failed (PR #${item.prNumber})\n\n${links}\n\n${
              fixIssueNumber
                ? `Auto-filed remediation issue **#${fixIssueNumber}** (${fixIssueUrl}) with the failed deploy runner logs so a verified fix PR can be opened.`
                : "_Factory paused before starting the next item until deployment is green._"
            }`
          ).catch(() => {});
          state.upsertItem(repoFull, item.issueNumber, {
            stage: "deploy_failed",
            deployFixIssueNumber: fixIssueNumber,
            deployFixIssueUrl: fixIssueUrl,
            reason: `Deploy workflow failed (${classification.category}): ${deploy.failedRuns.map((r) => r.name).join(", ")}`,
          });
          lessonsStore?.addLesson(repoFull, {
            source: "deploy_failure",
            rule: `Post-merge deploy failed (${classification.category}): ${deploy.failedRuns.map((r) => r.name).join(", ")}`,
            issueNumber: item.issueNumber,
          });
          outcomes.push({
            pr: item.prNumber,
            issue: item.issueNumber,
            action: fixIssueNumber ? "deploy_fix_issue_created" : "deploy_failed",
            fixIssueNumber,
          });
        }
      } else {
        const links = deploy.runs.map((r) => `- ${r.name}: ${r.htmlUrl}`).join("\n");
        state.upsertItem(repoFull, item.issueNumber, { stage: "monitoring_deploy" });
        updateIssuePipeline(repoFull, item.issueNumber, {
          phase: "monitoring_deploy",
          currentStep: `PR #${item.prNumber} deployed — monitoring live canary probes`,
        });
        let canarySummary = "";
        let rollbackDispatched = false;
        if (process.env.FACTORY_POST_DEPLOY_CANARY !== "false") {
          // Bounded so a slow probe never keeps the deploy (and its work-in-progress slot) open.
          const canary = await Promise.race([
            runMaintainCheck({ repoConfig, autoCreateIssues: false, logger }).catch(() => null),
            new Promise((resolve) => setTimeout(() => resolve(null), (Number(process.env.FACTORY_POST_DEPLOY_CANARY_TIMEOUT_SEC) || 90) * 1000).unref()),
          ]);
          if (canary) {
            const lines = canary.reports.map(
              (r) => `- \`${r.service}\`: **${r.verdict}** (${r.durationMs}ms)`
            );
            canarySummary = `\n\n### Live Post-Deploy Canary Probes\n${lines.join("\n")}`;
            // Deploys and rollbacks always run in GitHub Actions: on a canary breach the factory
            // only dispatches the repo's rollback workflow (opt-in via `rollbackWorkflow`).
            if (canary.ok === false && repoConfig.rollbackWorkflow) {
              rollbackDispatched = await dispatchWorkflow(repoConfig.owner, repoConfig.name, repoConfig.rollbackWorkflow, {
                ref: repoConfig.defaultBranch || "main",
                inputs: { action: "rollback", reason: `Factory canary breach after PR #${item.prNumber}` },
              }).then(
                () => true,
                (err) => {
                  logger.warn("deploy_rollback_dispatch_failed", {
                    repo: repoFull,
                    pr: item.prNumber,
                    error: err instanceof Error ? err.message : String(err),
                  });
                  return false;
                }
              );
            }
          }
        }
        if (rollbackDispatched) {
          updateAttempt(state, repoFull, item.issueNumber, (a) => {
            a.rolledBack = true;
          });
          await commentOnIssue(
            repoConfig.owner,
            repoConfig.name,
            item.issueNumber,
            `### Post-Deploy Canary Breach — Rollback Workflow Dispatched (PR #${item.prNumber})${canarySummary}\n\n_\`${repoConfig.rollbackWorkflow}\` is rolling production back to the previous version._`
          ).catch(() => {});
          state.upsertItem(repoFull, item.issueNumber, {
            stage: "deploy_failed",
            reason: `Canary breach after deploy; dispatched ${repoConfig.rollbackWorkflow}`,
          });
          outcomes.push({ pr: item.prNumber, issue: item.issueNumber, action: "deploy_rolled_back" });
          continue;
        }
        await commentOnIssue(
          repoConfig.owner,
          repoConfig.name,
          item.issueNumber,
          `### Post-Merge Deployment Verified (PR #${item.prNumber})\n\n${links || "No deploy workflow triggered for this change."}${canarySummary}\n\n_Deployment healthy; factory continuing to the next backlog item._`
        ).catch(() => {});
        state.upsertItem(repoFull, item.issueNumber, { stage: "deployed" });
        state.markStage(repoFull, item.issueNumber, "deployedAt");
        // After-deploy criteria: measured automatically once enough post-deploy traffic exists.
        let autoAt = null;
        if ((item.deferredChecks || []).length > 0 && process.env.FACTORY_POST_DEPLOY_CHECKS !== "false") {
          const delayMin = Number(repoConfig.postDeploy?.delayMin) || 30;
          autoAt = new Date(Date.now() + delayMin * 60_000).toISOString();
          state.upsertItem(repoFull, item.issueNumber, {
            postDeployCheck: { status: "pending", deployedAt: new Date().toISOString(), dueAt: autoAt },
          });
        }
        await openPostDeployCheck({ config, repoConfig, state, item, logger, autoAt }).catch(() => {});
        updateIssuePipeline(repoFull, item.issueNumber, {
          phase: "deployed",
          currentStep: `PR #${item.prNumber} deployed and verified`,
        });
        setOutcome(state, repoFull, item.issueNumber, "deployed", { deployedAt: new Date().toISOString() });
        logger.info("shepherd_deploy_verified", {
          repo: repoFull,
          issue: item.issueNumber,
          pr: item.prNumber,
        });
        outcomes.push({ pr: item.prNumber, issue: item.issueNumber, action: "deployed" });
      }
    }
  }

  return outcomes;
}
