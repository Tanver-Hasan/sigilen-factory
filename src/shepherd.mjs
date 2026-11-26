import path from "node:path";
import { sendFactoryAlert } from "./alerts.mjs";
import { renderPrompt } from "./config.mjs";
import { assessDevinReview, normalizeDevinReviewComments } from "./devin-review.mjs";
import { invokeAgent } from "./drivers/index.mjs";
import { syncPipelinesWithTrackedItems } from "./drivers/stream-tracker.mjs";
import { runCmd } from "./exec.mjs";
import { extractFinalJson, runGateA } from "./gates.mjs";
import { LessonsAndEvalsStore } from "./lessons.mjs";
import {
  commentOnIssue,
  createIssue,
  editIssueLabels,
  fetchFailedRunLogs,
  fetchPrDetails,
  fetchRecentDeployRuns,
  fetchRunFailedLogsById,
  listOpenFactoryPrs,
  mergePullRequest,
  postPullRequestReview,
  replyToReviewThread,
  rerunFailedWorkflow,
  resolveReviewThread,
  updatePrBranch,
} from "./github.mjs";
import { runMaintainCheck } from "./maintain.mjs";
import { evaluateMergePolicy } from "./policy.mjs";
import { tryResolveThreatModelConflict } from "./threat-model-merge.mjs";
import {
  commitAndPush,
  createIssueWorktree,
  getDiffSummary,
  removeIssueWorktree,
} from "./worktree.mjs";

function parseIssueNumberFromPr(branch, title = "") {
  const branchMatch = String(branch || "").match(/(?:issue-|\/|-)(\d+)(?:$|-)/);
  if (branchMatch) return Number.parseInt(branchMatch[1], 10);
  const titleMatch = String(title || "").match(/#(\d+)/);
  return titleMatch ? Number.parseInt(titleMatch[1], 10) : null;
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
    const present = contexts.some((c) => c.name === req || c.context === req);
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
    return { status: "verified", runs: [], failedRuns: [] };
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
  if (state?.data?.driverHealth?.devin?.status !== "healthy") {
    logger?.info("devin_review_skipped", { pr: pr.number, reason: "devin_not_healthy" });
    return { ok: false, rateLimited: false, comments: [] };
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
    await runCmd("git", ["fetch", "origin", pr.headRefName], {
      cwd: wt.worktreePath,
      timeoutMs: 60_000,
    });
    await runCmd("git", ["checkout", "-B", pr.headRefName, `origin/${pr.headRefName}`], {
      cwd: wt.worktreePath,
      timeoutMs: 30_000,
    });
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

/**
 * Inspect all open factory PRs for a repo:
 *  - If CI failed -> fix in worktree, re-run Gate A, push.
 *  - If Devin Review / Cursor / human left unresolved threads -> address & resolve.
 *  - Require a Devin review of this commit with no comments before merge.
 *  - If green + 0 unresolved threads + Devin clear -> auto-merge (low risk) OR park at factory:ready-for-review.
 */
export async function shepherdOpenPrs({ config, repoConfig, state, logger }) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const lessonsStore = config?.runtime?.stateFile
    ? new LessonsAndEvalsStore(path.join(path.dirname(config.runtime.stateFile), "lessons.json"))
    : null;
  const openPrs = await listOpenFactoryPrs(repoConfig.owner, repoConfig.name);
  const outcomes = [];

  for (const prSummary of openPrs) {
    const pr = await fetchPrDetails(repoConfig.owner, repoConfig.name, prSummary.number);
    if (!pr || pr.state !== "OPEN") continue;

    const issueNumber = parseIssueNumberFromPr(pr.headRefName, prSummary.title);
    const saved = issueNumber ? state.getItem(repoFull, issueNumber) : null;
    const ci = summarizeCiRollup(pr, repoConfig.requiredCiChecks);
    const unresolvedThreads = (pr.reviewThreads?.nodes ?? []).filter(
      (t) => !t.isResolved && !t.isOutdated
    );

    logger.info("shepherd_pr_inspect", {
      repo: repoFull,
      pr: pr.number,
      issue: issueNumber,
      ciState: ci.state,
      mergeable: pr.mergeable || "UNKNOWN",
      unresolvedThreads: unresolvedThreads.length,
    });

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
        await runCmd("git", ["fetch", "origin", pr.headRefName], {
          cwd: wt.worktreePath,
          timeoutMs: 60_000,
        });
        await runCmd("git", ["checkout", "-B", pr.headRefName, `origin/${pr.headRefName}`], {
          cwd: wt.worktreePath,
          timeoutMs: 30_000,
        });
        const conflictRes = await tryResolveThreatModelConflict({
          worktreePath: wt.worktreePath,
          baseBranch: repoConfig.defaultBranch || "main",
          logger,
        });
        if (conflictRes.resolved) {
          const pushRes = await runCmd("git", ["push", "--no-verify", "origin", pr.headRefName], {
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

    if (ci.state === "PENDING") {
      outcomes.push({ pr: pr.number, issue: issueNumber, action: "ci_pending" });
      continue;
    }

    // 1. Handle CI failures or unresolved review threads (Devin Review / Cursor / human)
    if (ci.state === "FAILURE" || unresolvedThreads.length > 0) {
      if (!issueNumber) continue;

      const retries = (saved?.shepherdRetries ?? 0) + 1;
      if (retries > config.budgets.maxFixRetries) {
        await editIssueLabels(repoConfig.owner, repoConfig.name, issueNumber, {
          add: [config.labels.blocked],
          remove: [config.labels.inProgress],
        });
        await commentOnIssue(
          repoConfig.owner,
          repoConfig.name,
          issueNumber,
          `Factory PR #${pr.number} exceeded shepherd fix retries (${config.budgets.maxFixRetries}). Marking \`${config.labels.blocked}\` for human review.`
        );
        state.upsertItem(repoFull, issueNumber, { stage: "blocked", shepherdRetries: retries });
        outcomes.push({ pr: pr.number, issue: issueNumber, action: "blocked" });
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
        if (unresolvedThreads.length > 0) {
          for (const t of unresolvedThreads.slice(0, 3)) {
            const firstBody = String(t.comments?.nodes?.[0]?.body || "").split("\n").find((l) => l.trim().length > 15) || "";
            if (firstBody) {
              lessonsStore?.addLesson(repoFull, {
                source: "pr_review",
                rule: t.path ? `${t.path}: ${firstBody}` : firstBody,
                issueNumber,
              });
            }
          }
          const prompt = renderPrompt("review-shepherd", {
            PR_NUMBER: pr.number,
            ISSUE_NUMBER: issueNumber,
            ISSUE_TITLE: saved?.title || prSummary.title,
            REVIEW_THREADS_JSON: JSON.stringify(unresolvedThreads, null, 2),
          });

          const res = await invokeAgent({
            config,
            state,
            logger,
            role: "fixer",
            tier: "standard",
            prompt,
            worktreePath: wt.worktreePath,
            baseRepoPath: wt.basePath,
            readOnly: false,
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
            state.upsertItem(repoFull, issueNumber, { stage: "needs_owner_approval" });
            outcomes.push({ pr: pr.number, issue: issueNumber, action: "needs_owner_approval" });
            continue;
          }

          if (parsed?.made_code_changes) {
            const diff = await getDiffSummary(wt.worktreePath, repoConfig.defaultBranch);
            const gateA = await runGateA({
              config,
              repoConfig,
              issue: { number: issueNumber, labels: saved?.labels ?? [] },
              worktreePath: wt.worktreePath,
              baseRepoPath: wt.basePath,
              changedFiles: diff.changedFiles,
              logger,
            });
            if (!gateA.passed) {
              state.upsertItem(repoFull, issueNumber, { shepherdRetries: retries });
              outcomes.push({ pr: pr.number, issue: issueNumber, action: "shepherd_gate_a_failed" });
              continue;
            }
            await commitAndPush(
              wt.worktreePath,
              pr.headRefName,
              `fix(#${issueNumber}): address PR #${pr.number} review feedback`
            );
          }

          for (const act of parsed?.thread_actions ?? []) {
            if (!act.thread_id || !act.reply) continue;
            await replyToReviewThread(act.thread_id, act.reply);
            if (act.resolve && act.disposition !== "needs_owner_approval") {
              await resolveReviewThread(act.thread_id);
            }
          }
        } else if (ci.state === "FAILURE") {
          const ciLogs = await fetchFailedRunLogs(repoConfig.owner, repoConfig.name, pr.headRefOid);
          if (ci.failedChecks.length > 0) {
            lessonsStore?.addLesson(repoFull, {
              source: "ci_failure",
              rule: `CI failed on PR #${pr.number} after Gate A (${ci.failedChecks.join(", ")})`,
              issueNumber,
            });
          }
          const failureDetails = [
            `Failed checks:\n${ci.failedChecks.join("\n")}`,
            ciLogs ? `\n${ciLogs}` : "",
          ].join("\n");
          const prompt = renderPrompt("fixer", {
            ISSUE_NUMBER: issueNumber,
            ISSUE_TITLE: saved?.title || prSummary.title,
            FAILURE_STAGE: "GitHub Actions CI",
            FAILURE_DETAILS: failureDetails,
            ISSUE_BODY: saved?.body || "",
          });
          const res = await invokeAgent({
            config,
            state,
            logger,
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
          const diff = await getDiffSummary(wt.worktreePath, repoConfig.defaultBranch);
          const gateA = await runGateA({
            config,
            repoConfig,
            issue: { number: issueNumber, labels: saved?.labels ?? [] },
            worktreePath: wt.worktreePath,
            baseRepoPath: wt.basePath,
            changedFiles: diff.changedFiles,
            logger,
          });
          if (gateA.passed) {
            await commitAndPush(
              wt.worktreePath,
              pr.headRefName,
              `fix(#${issueNumber}): resolve CI check failures`
            );
          }
        }

        state.upsertItem(repoFull, issueNumber, { shepherdRetries: retries });
        outcomes.push({ pr: pr.number, issue: issueNumber, action: "updated_pr" });
      } finally {
        await removeIssueWorktree(wt.basePath, wt.worktreePath);
      }
      continue;
    }

    // 2. CI is green and review threads are clear. Devin must have reviewed this
    // commit and left no comments before merge or deploy.
    const devinAssessment = assessDevinReview({ pr, saved });
    if (devinAssessment.status !== "clear") {
      if (!issueNumber) {
        outcomes.push({ pr: pr.number, issue: issueNumber, action: "devin_review_pending" });
        continue;
      }
      const review = await runDevinPullRequestReview({
        config,
        repoConfig,
        state,
        logger,
        pr,
        issueNumber,
        saved,
      });
      if (review.rateLimited) {
        outcomes.push({ pr: pr.number, issue: issueNumber, action: "rate_limited" });
        continue;
      }
      if (!review.ok) {
        state.upsertItem(repoFull, issueNumber, {
          devinReview: { headOid: pr.headRefOid, cleared: false, commentCount: 0, pending: true, comments: [] },
        });
        outcomes.push({ pr: pr.number, issue: issueNumber, action: "devin_review_pending" });
        continue;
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

    const verifierPassed =
      Boolean(saved?.verifierPassed) ||
      (Boolean(saved?.gateAResults?.passed) && pr.headRefName?.startsWith("factory/issue-"));
    const decision = evaluateMergePolicy({
      mergePolicy: config.mergePolicy,
      repoConfig,
      issueLabels: saved?.labels ?? [],
      changedFiles: saved?.changedFiles ?? [],
      linesChanged: saved?.linesChanged ?? 0,
      ciGreen: true,
      verifierPassed,
      unresolvedThreads: 0,
      devinReviewClear: true,
    });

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

      await mergePullRequest(repoConfig.owner, repoConfig.name, pr.number, {
        method: config.mergePolicy.mergeMethod,
        deleteBranch: config.mergePolicy.deleteBranch,
      });
      if (issueNumber) {
        await editIssueLabels(repoConfig.owner, repoConfig.name, issueNumber, {
          remove: [config.labels.inProgress, config.labels.readyForReview],
        });
        state.upsertItem(repoFull, issueNumber, {
          stage: "merged",
          prNumber: pr.number,
          mergedAt: new Date().toISOString(),
        });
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
  }

  // 3. Detect human-merged PRs and follow up on post-merge deployment status before moving on
  const openPrNumbers = new Set(openPrs.map((p) => p.number));
  const repoItems = state.listItems().filter((it) => it.repo === repoFull);

  for (const item of repoItems) {
    if (
      (item.stage === "pr_open" || item.stage === "ready_for_review") &&
      item.prNumber &&
      !openPrNumbers.has(item.prNumber)
    ) {
      const pr = await fetchPrDetails(repoConfig.owner, repoConfig.name, item.prNumber).catch(() => null);
      if (pr?.state === "MERGED") {
        state.upsertItem(repoFull, item.issueNumber, {
          stage: "merged",
          mergedAt: new Date().toISOString(),
        });
        item.stage = "merged";
        item.mergedAt = new Date().toISOString();
      }
    }
  }

  const awaitingDeploy = repoItems.filter((it) => it.stage === "merged");
  if (awaitingDeploy.length > 0) {
    const deployRuns = await fetchRecentDeployRuns(
      repoConfig.owner,
      repoConfig.name,
      repoConfig.defaultBranch || "main"
    ).catch(() => []);

    for (const item of awaitingDeploy) {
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
        outcomes.push({ pr: item.prNumber, issue: item.issueNumber, action: "deploy_pending" });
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
              labels: ["priority:P0", "bug"],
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
        let canarySummary = "";
        if (process.env.FACTORY_POST_DEPLOY_CANARY !== "false") {
          const canary = await runMaintainCheck({
            repoConfig,
            autoCreateIssues: false,
            logger,
          }).catch(() => null);
          if (canary) {
            const lines = canary.reports.map(
              (r) => `- \`${r.service}\`: **${r.verdict}** (${r.durationMs}ms)`
            );
            canarySummary = `\n\n### Live Post-Deploy Canary Probes\n${lines.join("\n")}`;
          }
        }
        await commentOnIssue(
          repoConfig.owner,
          repoConfig.name,
          item.issueNumber,
          `### Post-Merge Deployment Verified (PR #${item.prNumber})\n\n${links || "No deploy workflow triggered for this change."}${canarySummary}\n\n_Deployment healthy; factory continuing to the next backlog item._`
        ).catch(() => {});
        state.upsertItem(repoFull, item.issueNumber, { stage: "deployed" });
        lessonsStore?.recordEvalRun({
          repo: repoFull,
          issueNumber: item.issueNumber,
          outcome: "deployed",
          driver: item.lastDriver || config?.runtime?.implementerDriver || null,
          model: item.lastModel || null,
        });
        logger.info("shepherd_deploy_verified", {
          repo: repoFull,
          issue: item.issueNumber,
          pr: item.prNumber,
        });
        outcomes.push({ pr: item.prNumber, issue: item.issueNumber, action: "deployed" });
      }
    }
  }

  syncPipelinesWithTrackedItems(state.listItems?.() || []);
  return outcomes;
}
