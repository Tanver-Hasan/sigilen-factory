import { renderPrompt } from "./config.mjs";
import { invokeAgent } from "./drivers/index.mjs";
import { extractFinalJson, runGateA } from "./gates.mjs";
import {
  commentOnIssue,
  editIssueLabels,
  fetchPrDetails,
  listOpenFactoryPrs,
  mergePullRequest,
  replyToReviewThread,
  resolveReviewThread,
} from "./github.mjs";
import { evaluateMergePolicy } from "./policy.mjs";
import {
  commitAndPush,
  createIssueWorktree,
  getDiffSummary,
  removeIssueWorktree,
} from "./worktree.mjs";

function parseIssueNumberFromBranch(branch) {
  const match = String(branch || "").match(/^factory\/issue-(\d+)-/);
  return match ? Number.parseInt(match[1], 10) : null;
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

  for (const ctx of contexts) {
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
  return { state: rollup.state === "SUCCESS" ? "SUCCESS" : "FAILURE", failedChecks };
}

/**
 * Inspect all open factory PRs for a repo:
 *  - If CI failed -> fix in worktree, re-run Gate A, push.
 *  - If Devin Review / Cursor / human left unresolved threads -> address & resolve.
 *  - If green + 0 unresolved threads -> auto-merge (low risk) OR park at factory:ready-for-review.
 */
export async function shepherdOpenPrs({ config, repoConfig, state, logger }) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const openPrs = await listOpenFactoryPrs(repoConfig.owner, repoConfig.name);
  const outcomes = [];

  for (const prSummary of openPrs) {
    const pr = await fetchPrDetails(repoConfig.owner, repoConfig.name, prSummary.number);
    if (!pr || pr.state !== "OPEN") continue;

    const issueNumber = parseIssueNumberFromBranch(pr.headRefName);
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
      unresolvedThreads: unresolvedThreads.length,
    });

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
          const prompt = renderPrompt("fixer", {
            ISSUE_NUMBER: issueNumber,
            ISSUE_TITLE: saved?.title || prSummary.title,
            FAILURE_STAGE: "GitHub Actions CI",
            FAILURE_DETAILS: ci.failedChecks.join("\n"),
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

    // 2. CI is green & 0 unresolved review threads -> evaluate merge policy
    const decision = evaluateMergePolicy({
      mergePolicy: config.mergePolicy,
      repoConfig,
      issueLabels: saved?.labels ?? [],
      changedFiles: saved?.changedFiles ?? [],
      linesChanged: saved?.linesChanged ?? 0,
      ciGreen: true,
      verifierPassed: Boolean(saved?.verifierPassed),
      unresolvedThreads: 0,
    });

    if (decision.action === "auto_merge") {
      await mergePullRequest(repoConfig.owner, repoConfig.name, pr.number, {
        method: config.mergePolicy.mergeMethod,
        deleteBranch: config.mergePolicy.deleteBranch,
      });
      if (issueNumber) {
        await editIssueLabels(repoConfig.owner, repoConfig.name, issueNumber, {
          remove: [config.labels.inProgress, config.labels.readyForReview],
        });
        state.upsertItem(repoFull, issueNumber, { stage: "merged", prNumber: pr.number });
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

  return outcomes;
}
