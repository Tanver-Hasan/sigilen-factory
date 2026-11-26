import { renderPrompt } from "./config.mjs";
import { invokeAgent } from "./drivers/index.mjs";
import {
  extractFinalJson,
  formatGateASummary,
  formatVerifierMarkdown,
  runGateA,
  runGateB,
} from "./gates.mjs";
import {
  commentOnIssue,
  createPullRequest,
  editIssueLabels,
  fetchEpicWithSubIssues,
  fetchIssueStates,
  fetchOpenIssuesByLabel,
} from "./github.mjs";
import { parseDependencies, planBacklog, selectModelTier } from "./scheduler.mjs";
import { shepherdOpenPrs } from "./shepherd.mjs";
import {
  commitAndPush,
  createIssueWorktree,
  getDiffSummary,
  removeIssueWorktree,
} from "./worktree.mjs";

export async function loadBacklogPlan({ config, repoConfig, epicNumber, requireQueuedLabel }) {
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
  const issueStates = await fetchIssueStates(repoConfig.owner, repoConfig.name, depNumbers);

  const plan = planBacklog({
    issues,
    issueStates,
    labelsConfig: config.labels,
    requireQueuedLabel: Boolean(requireQueuedLabel),
  });

  return { epic, issues, issueStates, plan };
}

export async function processSingleIssue({ config, repoConfig, epic, issue, state, logger }) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const log = logger.child({ repo: repoFull, issue: issue.number });

  log.info("issue_claim", { title: issue.title, labels: issue.labels });
  await editIssueLabels(repoConfig.owner, repoConfig.name, issue.number, {
    add: [config.labels.inProgress],
    remove: [config.labels.queued],
  });

  const wt = await createIssueWorktree({
    reposDir: config.runtime.reposDir,
    worktreesDir: config.runtime.worktreesDir,
    repoConfig,
    issueNumber: issue.number,
    title: issue.title,
  });

  state.upsertItem(repoFull, issue.number, {
    title: issue.title,
    labels: issue.labels,
    body: issue.body,
    branch: wt.branch,
    worktreePath: wt.worktreePath,
    stage: "implementing",
  });

  try {
    const tier = selectModelTier(issue.labels);
    const epicContext = epic
      ? `Epic #${epic.number}: ${epic.title}\n\n${epic.body.slice(0, 2500)}`
      : "Standalone queued issue.";

    const implPrompt = renderPrompt("implementer", {
      EPIC_CONTEXT: epicContext,
      ISSUE_NUMBER: issue.number,
      ISSUE_TITLE: issue.title,
      ISSUE_LABELS: (issue.labels ?? []).join(", "),
      ISSUE_BODY: issue.body || "(no description)",
    });

    const implRes = await invokeAgent({
      config,
      state,
      logger: log,
      role: "implementer",
      tier,
      prompt: implPrompt,
      worktreePath: wt.worktreePath,
      baseRepoPath: wt.basePath,
      readOnly: false,
    });

    if (implRes.rateLimited) {
      log.warn("issue_paused_rate_limit");
      await editIssueLabels(repoConfig.owner, repoConfig.name, issue.number, {
        remove: [config.labels.inProgress],
      });
      state.upsertItem(repoFull, issue.number, { stage: "paused_rate_limit" });
      return { status: "rate_limited", issue: issue.number };
    }

    const implJson = extractFinalJson(implRes.stdout);
    if (implJson?.status === "needs_owner_approval") {
      log.warn("issue_needs_owner_approval", { reason: implJson.decision_needed });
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
          implJson.decision_needed || implJson.summary || "Agent hit an AGENTS.md hard stop.",
          "",
          "_Worktree cleaned up; factory continuing to the next eligible subtask._",
        ].join("\n")
      );
      state.upsertItem(repoFull, issue.number, { stage: "needs_owner_approval" });
      return { status: "needs_owner_approval", issue: issue.number };
    }

    if (!implRes.ok || implJson?.status === "blocked") {
      await markBlocked(config, repoConfig, issue.number, state, implJson?.summary || implRes.stderr);
      return { status: "blocked", issue: issue.number };
    }

    // Closed-loop Gate A -> Gate B verification cycles
    let gateA = null;
    let gateB = null;
    let diffSummary = null;

    for (let verifyCycle = 1; verifyCycle <= config.budgets.maxVerifyCycles; verifyCycle++) {
      // Gate A deterministic loop (bounded retries)
      let gateAPassed = false;
      for (let fixAttempt = 0; fixAttempt <= config.budgets.maxFixRetries; fixAttempt++) {
        diffSummary = await getDiffSummary(wt.worktreePath, repoConfig.defaultBranch);
        gateA = await runGateA({
          config,
          repoConfig,
          issue,
          worktreePath: wt.worktreePath,
          baseRepoPath: wt.basePath,
          changedFiles: diffSummary.changedFiles,
          logger: log,
        });

        if (gateA.passed) {
          gateAPassed = true;
          break;
        }

        if (fixAttempt === config.budgets.maxFixRetries) break;

        const failedStep = gateA.results.find((r) => !r.passed);
        log.warn("gate_a_retry_fixer", {
          attempt: fixAttempt + 1,
          failedCheck: failedStep?.name,
        });

        const fixPrompt = renderPrompt("fixer", {
          ISSUE_NUMBER: issue.number,
          ISSUE_TITLE: issue.title,
          FAILURE_STAGE: `Gate A (${failedStep?.name || "checks"})`,
          FAILURE_DETAILS: failedStep?.output || "Unknown Gate A failure",
          ISSUE_BODY: issue.body || "",
        });

        const fixRes = await invokeAgent({
          config,
          state,
          logger: log,
          role: "fixer",
          tier: "fast",
          prompt: fixPrompt,
          worktreePath: wt.worktreePath,
          baseRepoPath: wt.basePath,
          readOnly: false,
        });

        if (fixRes.rateLimited) {
          await editIssueLabels(repoConfig.owner, repoConfig.name, issue.number, {
            remove: [config.labels.inProgress],
          });
          state.upsertItem(repoFull, issue.number, { stage: "paused_rate_limit" });
          return { status: "rate_limited", issue: issue.number };
        }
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

      state.upsertItem(repoFull, issue.number, {
        stage: "gate_a_passed",
        changedFiles: diffSummary.changedFiles,
        linesChanged: diffSummary.linesChanged,
      });

      // Gate B: Independent read-only Verifier
      gateB = await runGateB({
        config,
        state,
        logger: log,
        issue,
        gateA,
        diffSummary,
        worktreePath: wt.worktreePath,
        baseRepoPath: wt.basePath,
      });

      if (gateB.rateLimited) {
        await editIssueLabels(repoConfig.owner, repoConfig.name, issue.number, {
          remove: [config.labels.inProgress],
        });
        state.upsertItem(repoFull, issue.number, { stage: "paused_rate_limit" });
        return { status: "rate_limited", issue: issue.number };
      }

      if (gateB.passed) {
        break;
      }

      if (verifyCycle === config.budgets.maxVerifyCycles) {
        await markBlocked(
          config,
          repoConfig,
          issue.number,
          state,
          `Independent Verifier rejected after ${config.budgets.maxVerifyCycles} cycles:\n\n${formatVerifierMarkdown(gateB.verdict, gateB.driver, gateB.model)}`
        );
        return { status: "blocked", issue: issue.number };
      }

      log.warn("gate_b_rejected_rework", {
        cycle: verifyCycle,
        defects: gateB.verdict?.defects?.length ?? 0,
      });

      const reworkPrompt = renderPrompt("fixer", {
        ISSUE_NUMBER: issue.number,
        ISSUE_TITLE: issue.title,
        FAILURE_STAGE: "Gate B (Independent Verifier)",
        FAILURE_DETAILS: JSON.stringify(gateB.verdict, null, 2),
        ISSUE_BODY: issue.body || "",
      });

      const reworkRes = await invokeAgent({
        config,
        state,
        logger: log,
        role: "fixer",
        tier,
        prompt: reworkPrompt,
        worktreePath: wt.worktreePath,
        baseRepoPath: wt.basePath,
        readOnly: false,
      });

      if (reworkRes.rateLimited) {
        await editIssueLabels(repoConfig.owner, repoConfig.name, issue.number, {
          remove: [config.labels.inProgress],
        });
        state.upsertItem(repoFull, issue.number, { stage: "paused_rate_limit" });
        return { status: "rate_limited", issue: issue.number };
      }
    }

    // Both Gate A and Gate B passed -> commit, push, open PR!
    const commitMsg = `${issue.title.slice(0, 72)}\n\nCloses #${issue.number}`;
    await commitAndPush(wt.worktreePath, wt.branch, commitMsg);

    const prBody = [
      `Closes #${issue.number}`,
      epic ? `Parent Epic: #${epic.number}` : "",
      "",
      "### Summary",
      implJson?.summary || "Implemented per issue specification.",
      "",
      "### Gate A: Deterministic Local Verification",
      formatGateASummary(gateA),
      "",
      formatVerifierMarkdown(gateB.verdict, gateB.driver, gateB.model),
    ]
      .filter((l) => l !== null && l !== undefined)
      .join("\n");

    const pr = await createPullRequest(repoConfig.owner, repoConfig.name, {
      base: repoConfig.defaultBranch,
      head: wt.branch,
      title: `${issue.title} (#${issue.number})`,
      body: prBody,
    });

    state.upsertItem(repoFull, issue.number, {
      stage: "pr_open",
      prNumber: pr.number,
      prUrl: pr.url,
      verifierPassed: true,
      changedFiles: diffSummary.changedFiles,
      linesChanged: diffSummary.linesChanged,
    });

    log.info("pr_created", { pr: pr.number, url: pr.url });
    return { status: "pr_open", issue: issue.number, prNumber: pr.number, prUrl: pr.url };
  } finally {
    await removeIssueWorktree(wt.basePath, wt.worktreePath);
  }
}

async function markBlocked(config, repoConfig, issueNumber, state, detail) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  await editIssueLabels(repoConfig.owner, repoConfig.name, issueNumber, {
    add: [config.labels.blocked],
    remove: [config.labels.inProgress],
  });
  await commentOnIssue(
    repoConfig.owner,
    repoConfig.name,
    issueNumber,
    `### Factory Blocked\n\n${detail}\n\n_Worktree cleaned up; continuing with remaining unblocked subtasks._`
  );
  state.upsertItem(repoFull, issueNumber, { stage: "blocked" });
}

/**
 * Main closed-loop factory pass:
 *   1. Shepherd existing open factory PRs (CI, Devin/Cursor reviews, merge/park)
 *   2. Pick and execute up to `maxSubtasks` eligible subtasks sequentially
 */
export async function runFactoryPass({
  config,
  repoConfig,
  epicNumber,
  requireQueuedLabel = false,
  maxSubtasks = config.budgets.maxSubtasksPerRun,
  state,
  logger,
}) {
  const shepherdOutcomes = await shepherdOpenPrs({ config, repoConfig, state, logger });
  const results = [];

  for (let i = 0; i < maxSubtasks; i++) {
    const { epic, plan } = await loadBacklogPlan({
      config,
      repoConfig,
      epicNumber,
      requireQueuedLabel,
    });

    if (plan.eligible.length === 0) {
      logger.info("factory_queue_empty", {
        repo: `${repoConfig.owner}/${repoConfig.name}`,
        epic: epicNumber ?? null,
        skippedCount: plan.skipped.length,
      });
      break;
    }

    const next = plan.eligible[0];
    const outcome = await processSingleIssue({
      config,
      repoConfig,
      epic,
      issue: next.issue,
      state,
      logger,
    });
    results.push(outcome);

    if (outcome.status === "rate_limited") {
      logger.warn("factory_pausing_all_drivers_rate_limited");
      break;
    }
  }

  return { shepherdOutcomes, results };
}
