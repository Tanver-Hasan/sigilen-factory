import crypto from "node:crypto";
import path from "node:path";
import { sendFactoryAlert } from "./alerts.mjs";
import { renderPrompt } from "./config.mjs";
import { buildContextPack } from "./context-pack.mjs";
import { invokeAgent, selectDistributedDrivers } from "./drivers/index.mjs";
import {
  finishIssuePipeline,
  getLiveAgentsSnapshot,
  startIssuePipeline,
  syncPipelinesWithTrackedItems,
  updateIssuePipeline,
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
import {
  extractFinalJson,
  formatGateASummary,
  formatVerifierMarkdown,
  isInfraGateFailure,
  runGateA,
  runGateB,
} from "./gates.mjs";
import {
  closeIssue,
  commentOnIssue,
  createPullRequest,
  editIssueLabels,
  fetchEpicWithSubIssues,
  fetchIssueComments,
  fetchIssueStates,
  fetchOpenEpics,
  fetchOpenIssuesByLabel,
  fetchSingleIssue,
} from "./github.mjs";
import { extractLessonMetadata, LessonsAndEvalsStore } from "./lessons.mjs";
import { checkIssueReadiness, clarifyUnclearIssue } from "./planner.mjs";
import { parseDependencies, planBacklog, selectModelTier } from "./scheduler.mjs";
import { shepherdOpenPrs } from "./shepherd.mjs";
import {
  commitAndPush,
  createIssueWorktree,
  getDiffSummary,
  removeIssueWorktree,
} from "./worktree.mjs";

export async function loadBacklogPlan({
  config,
  repoConfig,
  epicNumber,
  requireQueuedLabel,
  activeIssues = [],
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
  const issueStates = await fetchIssueStates(repoConfig.owner, repoConfig.name, depNumbers);

  const inProgressIssues = issues.filter((i) =>
    (i.labels ?? []).includes(config.labels.inProgress)
  );
  const combinedActive = [...inProgressIssues, ...activeIssues];

  const plan = planBacklog({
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

function hashDiffSummary(diffSummary) {
  if (!diffSummary) return "";
  return computeDiffHash(`${(diffSummary.changedFiles || []).join("\n")}\0${diffSummary.diff || ""}`);
}

export function resolveResumeStage({ resumed, existingItem, currentDiffHash, changedFilesCount }) {
  if (!resumed || !existingItem || !changedFilesCount) return "implementing";
  if (existingItem.stage === "approved" || existingItem.stage === "needs_owner_approval") {
    return "implementing";
  }
  if (
    existingItem.stage === "gate_b_rework" &&
    existingItem.gateBDiffHash &&
    existingItem.gateBDiffHash === currentDiffHash &&
    existingItem.gateBVerdict &&
    typeof existingItem.gateBVerdict === "object"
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
};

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
    if (!(item.stage in RESUMABLE_STAGE_PRIORITY)) continue;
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
      updatedAt: item.updatedAt || "",
    });
  }

  candidates.sort(
    (a, b) => a.priority - b.priority || String(b.updatedAt).localeCompare(String(a.updatedAt))
  );
  return candidates.map((c) => c.issue);
}

/** Interrupted items to resume after a restart. Deferred items stay out until an engineer returns them. */
export function selectBootResumeItems(items = [], limit = 1) {
  return [...items]
    .filter(
      (item) =>
        !item?.deferred &&
        Number.isInteger(item?.issueNumber) &&
        item.stage in RESUMABLE_STAGE_PRIORITY &&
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

export async function processSingleIssue({ config, repoConfig, epic, issue, state, logger }) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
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

  const readiness = checkIssueReadiness(issue);
  if (!readiness.ready) {
    log.warn("issue_readiness_warning", { warnings: readiness.warnings });
  }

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

  if (!priorState?.claimCommentPosted) {
    const driverLabel = config.runtime.implementerDriver || "auto";
    await commentOnIssue(
      repoConfig.owner,
      repoConfig.name,
      issue.number,
      [
        "<!-- factory:claimed -->",
        "### Claimed by VerifyX Factory",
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
      if (resolved === "gate_b_rework" || resolved === "gate_b" || resolved === "gate_a") {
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

  try {
    let implJson = priorState?.implSummary ? { status: "completed", summary: priorState.implSummary } : null;

    if (resumeStage === "implementing") {
      // Phase 1-2 Auto-Clarify: if the issue failed readiness checks, ask the Frontier Research & Plan Agent to clarify & update instructions first
      if (
        !readiness.ready &&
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
          logger,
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
            .map((c) => `**@${c.author}** (${c.createdAt.slice(0, 19)}):\n${c.body.slice(0, 1500)}`)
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
      }).catch(() => ({ markdown: "(Context pack unavailable.)", packages: [], files: [] }));

      const issueMeta = extractLessonMetadata(
        `${issue.title || ""}\n${issue.body || ""}`,
        contextPack.packages || []
      );

      const implPrompt = renderPrompt("implementer", {
        REPO_LESSONS: lessonsStore.formatLessonsPromptBlock(repoFull, {
          packages: issueMeta.packages,
          domains: issueMeta.domains,
        }),
        CONTEXT_PACK: contextPack.markdown,
        EPIC_CONTEXT: epicContext,
        ISSUE_NUMBER: issue.number,
        ISSUE_TITLE: issue.title,
        ISSUE_LABELS: (issue.labels ?? []).join(", "),
        ISSUE_BODY: `${issue.body || "(no description)"}${commentsBlock}`,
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
        onDriverStart: ({ driver, model, role }) =>
          updateIssuePipeline(repoFull, issue.number, {
            phase: "implementing",
            activeDriver: driver,
            activeModel: model || "default",
            activeRole: role,
            currentStep: `Implementer (${driver}${model ? `/${model}` : ""}) writing code`,
          }),
      });

      if (implRes.driver) {
        state.upsertItem(repoFull, issue.number, {
          lastDriver: implRes.driver,
          lastModel: implRes.model ?? null,
        });
      }

      if (implRes.rateLimited) {
        log.warn("issue_paused_rate_limit");
        await editIssueLabels(repoConfig.owner, repoConfig.name, issue.number, {
          remove: [config.labels.inProgress],
        });
        state.upsertItem(repoFull, issue.number, { stage: "paused_rate_limit" });
        return { status: "rate_limited", issue: issue.number };
      }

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
        return { status: "already_completed", issue: issue.number };
      }

      if (!implRes.ok || implJson?.status === "blocked") {
        const detail =
          implJson?.summary ||
          implRes.stderr?.trim() ||
          implRes.stdout?.trim().slice(-1200) ||
          `Worker "${implRes.driver || "unknown"}" exited with code ${implRes.code}${implRes.timedOut ? " (timed out)" : ""}.`;
        await markBlocked(config, repoConfig, issue.number, state, detail);
        return { status: "blocked", issue: issue.number };
      }

      state.upsertItem(repoFull, issue.number, {
        implCompleted: true,
        implSummary: implJson?.summary || "",
      });
    }

    // Closed-loop Gate A -> Gate B verification cycles
    let gateA =
      resumeStage === "gate_b" || resumeStage === "gate_b_rework"
        ? priorState?.gateAResults || { passed: true, results: [] }
        : null;
    let gateB = null;
    let diffSummary = resumeDiffSummary;

    for (let verifyCycle = 1; verifyCycle <= config.budgets.maxVerifyCycles; verifyCycle++) {
      // Skip Gate A on cycle 1 if resuming from a verified identical diff hash
      const reuseCachedGateA =
        verifyCycle === 1 && (resumeStage === "gate_b" || resumeStage === "gate_b_rework");
      const reuseCachedGateB =
        verifyCycle === 1 &&
        resumeStage === "gate_b_rework" &&
        Boolean(priorState?.gateBVerdict && typeof priorState.gateBVerdict === "object");
      let gateAPassed = reuseCachedGateA;

      for (let fixAttempt = 0; !reuseCachedGateA && fixAttempt <= config.budgets.maxFixRetries; fixAttempt++) {
        diffSummary = await getDiffSummary(wt.worktreePath, repoConfig.defaultBranch);
        gateA = await runGateA({
          config,
          repoConfig,
          issue,
          worktreePath: wt.worktreePath,
          baseRepoPath: wt.basePath,
          changedFiles: diffSummary.changedFiles,
          logger: log,
          cycle: verifyCycle,
        });

        if (gateA.passed) {
          gateAPassed = true;
          break;
        }

        if (fixAttempt === config.budgets.maxFixRetries) break;

        const failedStep = gateA.results.find((r) => !r.passed);
        gateARetriesUsed += 1;
        if (failedStep?.name) {
          lessonsStore.addLesson(repoFull, {
            source: `gate_a:${failedStep.name}`,
            rule: `Ensure ${failedStep.name} passes before finishing (${String(failedStep.output || "").split("\n").find((l) => /error|fail/i.test(l)) || "check failed"})`,
            issueNumber: issue.number,
          });
        }
        log.warn("gate_a_retry_fixer", {
          attempt: fixAttempt + 1,
          failedCheck: failedStep?.name,
        });

        updateIssuePipeline(repoFull, issue.number, {
          phase: "gate_a",
          currentStep: `Gate A failed (${failedStep?.name || "check"}) — fixer retry ${fixAttempt}`,
        });

        const priorAttempts = Array.isArray(state.getItem(repoFull, issue.number)?.priorFixAttempts)
          ? [...state.getItem(repoFull, issue.number).priorFixAttempts]
          : [];
        const fixPrompt = renderPrompt("fixer", {
          ISSUE_NUMBER: issue.number,
          ISSUE_TITLE: issue.title,
          FAILURE_STAGE: `Gate A (${failedStep?.name || "checks"})`,
          FAILURE_DETAILS: failedStep?.output || "Unknown Gate A failure",
          PREVIOUS_ATTEMPTS:
            priorAttempts.length > 0 ? priorAttempts.join("\n") : "(none — first attempt)",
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
          onDriverStart: ({ driver, model, role }) =>
            updateIssuePipeline(repoFull, issue.number, {
              phase: "gate_a",
              activeDriver: driver,
              activeModel: model || "default",
              activeRole: role,
              currentStep: `Gate A fixer (${driver}${model ? `/${model}` : ""}) retrying ${failedStep?.name || "check"}`,
            }),
        });

        if (fixRes.rateLimited) {
          await editIssueLabels(repoConfig.owner, repoConfig.name, issue.number, {
            remove: [config.labels.inProgress],
          });
          state.upsertItem(repoFull, issue.number, { stage: "paused_rate_limit" });
          return { status: "rate_limited", issue: issue.number };
        }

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
        state.upsertItem(repoFull, issue.number, {
          stage: "gate_a_passed",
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

        // Gate B: Independent read-only Verifier
        updateIssuePipeline(repoFull, issue.number, {
          phase: "gate_b",
          currentStep: `Gate B (${config.runtime.verifierDriver}) verifying diff — cycle ${verifyCycle}`,
        });
        gateBCyclesUsed = verifyCycle;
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
        });

        if (gateB.rateLimited) {
          await editIssueLabels(repoConfig.owner, repoConfig.name, issue.number, {
            remove: [config.labels.inProgress],
          });
          state.upsertItem(repoFull, issue.number, { stage: "paused_rate_limit" });
          return { status: "rate_limited", issue: issue.number };
        }

        if (gateB.passed) {
          state.upsertItem(repoFull, issue.number, {
            gateBVerdict: null,
            gateBDiffHash: null,
            gateBDriver: null,
            gateBModel: null,
          });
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
      const reworkPrompt = renderPrompt("fixer", {
        ISSUE_NUMBER: issue.number,
        ISSUE_TITLE: issue.title,
        FAILURE_STAGE: "Gate B (Independent Verifier)",
        FAILURE_DETAILS: JSON.stringify(gateB.verdict, null, 2),
        PREVIOUS_ATTEMPTS:
          priorReworkAttempts.length > 0 ? priorReworkAttempts.join("\n") : "(none — first attempt)",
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
        onDriverStart: ({ driver, model, role }) =>
          updateIssuePipeline(repoFull, issue.number, {
            phase: "gate_b",
            activeDriver: driver,
            activeModel: model || "default",
            activeRole: role,
            currentStep: `Gate B fixer (${driver}${model ? `/${model}` : ""}) reworking`,
          }),
      });

      if (reworkRes.rateLimited) {
        await editIssueLabels(repoConfig.owner, repoConfig.name, issue.number, {
          remove: [config.labels.inProgress],
        });
        state.upsertItem(repoFull, issue.number, { stage: "paused_rate_limit" });
        return { status: "rate_limited", issue: issue.number };
      }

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
      reason: "",
      shepherdRetries: 0,
      changedFiles: diffSummary.changedFiles,
      linesChanged: diffSummary.linesChanged,
    });

    const issuePackages = extractLessonMetadata(`${issue.title || ""}\n${issue.body || ""}`).packages;
    lessonsStore.recordEvalRun({
      repo: repoFull,
      issueNumber: issue.number,
      outcome: "pr_open",
      driver: state.getItem(repoFull, issue.number)?.lastDriver || config.runtime.implementerDriver,
      model: state.getItem(repoFull, issue.number)?.lastModel || null,
      tier,
      packages: issuePackages,
      gateARetries: gateARetriesUsed,
      gateBCycles: gateBCyclesUsed,
      gateBDefectsCaught,
      durationMs: Date.now() - issueStartedAt,
    });

    log.info("pr_created", { pr: pr.number, url: pr.url });
    updateIssuePipeline(repoFull, issue.number, {
      phase: "awaiting_deploy",
      currentStep: `PR #${pr.number} opened — tracking until deploy`,
    });
    keepPipelineUntilDeploy = true;
    return { status: "pr_open", issue: issue.number, prNumber: pr.number, prUrl: pr.url };
  } finally {
    if (!keepPipelineUntilDeploy) finishIssuePipeline(repoFull, issue.number);
    await removeIssueWorktree(wt.basePath, wt.worktreePath);
  }
}

/**
 * Self-healing blocked-item selector:
 * Automatically re-queues at most ONCE (`autoUnblockCount < 1`) when new commits land on
 * `main` (e.g. a broken shared test stub was fixed) OR after 2h for transient infra blocks,
 * while never auto-unblocking policy/approval blocks (`gate-integrity`, `needs_owner_approval`).
 */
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
  state.upsertItem(repoFull, issueNumber, {
    stage: "blocked",
    reason: String(detail || "").slice(0, 4000),
    blockedBaseSha: baseSha || item?.blockedBaseSha || "",
    autoUnblockCount: item?.autoUnblockCount || 0,
  });
  try {
    const lessonsStore = new LessonsAndEvalsStore(
      path.join(path.dirname(config.runtime.stateFile), "lessons.json")
    );
    const meta = extractLessonMetadata(`${item?.title || ""}\n${detail || ""}`);
    lessonsStore.recordEvalRun({
      repo: repoFull,
      issueNumber,
      outcome: "blocked",
      driver: item?.lastDriver || config.runtime.implementerDriver,
      model: item?.lastModel || null,
      tier: selectModelTier(item?.labels || []),
      packages: meta.packages,
    });
  } catch {
    // Non-fatal eval telemetry recording
  }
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
    const reservedForDeploy = (getLiveAgentsSnapshot().pipelines || []).filter(
      (p) => p.phase === "awaiting_deploy"
    ).length;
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
  onEpicAdvance = null,
  state,
  logger,
}) {
  const evalScorecards = config?.runtime?.stateFile
    ? new LessonsAndEvalsStore(
        path.join(path.dirname(config.runtime.stateFile), "lessons.json")
      ).getEvalSummary().byModel
    : null;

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
    const res = await processSingleIssue({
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

  // Self-healing watchdog: auto-unblock eligible blocked items once after main advances or transient infra cooldown
  if (process.env.FACTORY_SELF_HEAL_BLOCKED !== "false") {
    try {
      const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
      const baseRepoDir = path.join(config.runtime.reposDir, repoConfig.name);
      let currentMainSha = "";
      if (config.runtime.reposDir) {
        const { runCmd } = await import("./exec.mjs");
        const shaRes = await runCmd(
          "git",
          ["rev-parse", `origin/${repoConfig.defaultBranch || "main"}`],
          { cwd: baseRepoDir, timeoutMs: 10_000 }
        ).catch(() => null);
        if (shaRes?.code === 0) currentMainSha = String(shaRes.stdout || "").trim();
      }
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
      const fixRes = await processSingleIssue({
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

  const waitForPrDeploy = !bypassDeployWait && process.env.FACTORY_WAIT_FOR_PR_DEPLOY !== "false";
  const blockingActions = new Set([
    "ci_pending",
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
  const pendingPrs = shepherdOutcomes.filter((o) => blockingActions.has(o.action));
  const deployedIssues = shepherdOutcomes.filter((outcome) => outcome.action === "deployed");
  if (waitForPrDeploy && pendingPrs.length > 0 && deployedIssues.length === 0) {
    logger.info("factory_waiting_on_pr_deploy", {
      repo: `${repoConfig.owner}/${repoConfig.name}`,
      epic: epicNumber ?? null,
      pending: pendingPrs.map((p) => ({ pr: p.pr, issue: p.issue, action: p.action })),
    });
    return { shepherdOutcomes, results: [] };
  }
  if (deployedIssues.length > 0) {
    logger.info("factory_refill_after_deploy", {
      repo: `${repoConfig.owner}/${repoConfig.name}`,
      deployed: deployedIssues.map((outcome) => outcome.issue),
    });
  }

  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const maxParallel = Math.max(1, Number(concurrency) || 1);
  let activeEpicNumber = epicNumber ?? null;
  const triedEpics = new Set(activeEpicNumber ? [activeEpicNumber] : []);
  const claimedIssueNumbers = new Set();
  const backfillEnabled = process.env.FACTORY_CROSS_EPIC_BACKFILL !== "false";

  const assignDriver = (activeDriverCounts) => {
    const { assignments } = selectDistributedDrivers({
      config,
      state,
      count: 1,
      role: "implementer",
      activeDriverCounts,
      evalScorecards,
    });
    return assignments[0] || null;
  };

  const tryClaimFromEpic = async (targetEpicNum, activeIssues) => {
    const loaded = await loadBacklogPlan({
      config,
      repoConfig,
      epicNumber: targetEpicNum,
      requireQueuedLabel,
      activeIssues,
    });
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

    const interrupted = findInterruptedResumableIssues({
      repoFull,
      issues: loaded.issues,
      state,
      labelsConfig: config.labels,
    }).filter((i) => !isClaimedElsewhere(i.number));

    if (interrupted.length > 0) {
      return { loaded, issue: interrupted[0], resumedInterrupted: true };
    }

    const eligible = loaded.plan.eligible.find(
      (e) => !isClaimedElsewhere(e.issue.number)
    );
    if (eligible) {
      return { loaded, issue: eligible.issue, resumedInterrupted: false };
    }
    return { loaded, issue: null, resumedInterrupted: false };
  };

  const { results, hitRateLimit } = await runRollingWorkerPool({
    maxParallel,
    maxItems: maxSubtasks,
    claimNext: async ({ activeIssues, activeDriverCounts }) => {
      // 1. Try primary active Epic first
      const primary = await tryClaimFromEpic(activeEpicNumber, activeIssues);
      if (primary.issue && reserveGlobalIssueClaim(repoFull, primary.issue.number)) {
        claimedIssueNumbers.add(primary.issue.number);
        const assigned = assignDriver(activeDriverCounts);
        startIssuePipeline({
          repo: repoFull,
          issueNumber: primary.issue.number,
          title: primary.issue.title,
          tier: selectModelTier(primary.issue.labels),
        });
        if (primary.resumedInterrupted) {
          logger.info("run_next_prioritized_interrupted", {
            repo: repoFull,
            issues: [primary.issue.number],
          });
        }
        return {
          issue: primary.issue,
          epic: primary.loaded.epic,
          assigned,
          driver: assigned?.primary || config.runtime.implementerDriver,
        };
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
            claimedIssueNumbers.add(candClaim.issue.number);
            const assigned = assignDriver(activeDriverCounts);
            startIssuePipeline({
              repo: repoFull,
              issueNumber: candClaim.issue.number,
              title: candClaim.issue.title,
              tier: selectModelTier(candClaim.issue.labels),
            });
            if (activeIssues.length === 0 && autoAdvanceEpic && !triedEpics.has(cand.number)) {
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
                driver: assigned?.primary || config.runtime.implementerDriver,
              });
            }
            return {
              issue: candClaim.issue,
              epic: candClaim.loaded.epic,
              assigned,
              driver: assigned?.primary || config.runtime.implementerDriver,
            };
          }
        }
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
    runTask: async ({ issue, epic: issueEpic, assigned }) => {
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
        return await processSingleIssue({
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
    },
  });

  if (hitRateLimit) {
    logger.warn("factory_pausing_all_drivers_rate_limited");
  }

  return { shepherdOutcomes, results };
}
