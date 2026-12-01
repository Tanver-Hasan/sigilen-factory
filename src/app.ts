import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dispatch, observe, setProvider } from "@flue/runtime";
import { createAgentRouter } from "@flue/runtime/routing";
import { Cron } from "croner";
import { saveCheckpoint } from "./checkpoint.mjs";
import { runCmd } from "./exec.mjs";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { FactoryDirector } from "./agents/factory-director.ts";
import { factoryCliProvider } from "./flue/cli-provider.ts";
import {
  awsMcpPublicStatus,
  awsOAuthRedirectUri,
  clearAwsMcpToken,
  completeAwsMcpOAuth,
  ensureAwsMcpAccessToken,
  loadAwsMcpAuth,
  probeAwsMcp,
  saveAwsMcpToken,
  startAwsMcpOAuth,
} from "./aws-mcp.mjs";
import {
  clearCloudflareMcpToken,
  cloudflareMcpPublicStatus,
  cloudflareOAuthRedirectUri,
  ensureCloudflareMcpAccessToken,
  completeCloudflareMcpOAuth,
  loadCloudflareMcpAuth,
  probeCloudflareMcp,
  saveCloudflareMcpToken,
  startCloudflareMcpOAuth,
} from "./cloudflare-mcp.mjs";
import { createCoalescingRunner } from "./coalesce.mjs";
import { FACTORY_ROOT, getRepoConfig, loadConfig } from "./config.mjs";
import { listAttempts, listTranscripts, planQuality, readTranscript, summarizeAttempts, transcriptsDir } from "./evals.mjs";
import { computeScorecard } from "./scorecard.mjs";
import { bottleneckReport } from "./bottlenecks.mjs";
import { analyzeWatch, appendSnapshot, buildSnapshot, parseDockerStats, pruneSnapshots, readSnapshots } from "./watch.mjs";
import { researchBudgetStatus } from "./project-knowledge.mjs";
import { recordWastePapercuts, wasteReport } from "./waste-report.mjs";
import { runAutonomyPass } from "./autonomy.mjs";
import { readFindingStats } from "./finding-check.mjs";
import { computeLeadTimeStats } from "./lead-time.mjs";
import { regressionReport } from "./regression-suite.mjs";
import { validateDeployedService } from "./deploy-check.mjs";
import { earliestImplementerReadyAt, invokeAgent, markFactoryStopping, probeDrivers, selectDistributedDrivers } from "./drivers/index.mjs";
import { cleanupOrphanWorkerContainers, getSandboxConcurrencyStats } from "./drivers/sandbox.mjs";
import { createQuotaReopenScheduler } from "./drivers/quota-reopen.mjs";
import { laterQuotaReset } from "./drivers/quota-reset.mjs";
import {
  cancelDriverOAuthLogin,
  getAllDriverOAuthStatuses,
  startDriverOAuthLogin,
  submitDriverOAuthCode,
} from "./drivers/oauth-login.mjs";
import { drainLoad, finishIssuePipeline, getLiveAgentsSnapshot, syncPipelinesWithTrackedItems, usedBuildSlots } from "./drivers/stream-tracker.mjs";
import { closeIssue, closePullRequest, commentOnIssue, editIssueLabels, fetchEpicWithSubIssues, fetchOpenEpics } from "./github.mjs";
import { LessonsAndEvalsStore } from "./lessons.mjs";
import { rulesSummary } from "./project-rules.mjs";
import { coordinateQueue, coordinatorStatus, hasResearchProposal, readyToQueue } from "./coordinator.mjs";
import { mergeAnyway } from "./merge-override.mjs";
import { registerOps } from "./ops-routes.ts";
import { isOn, setSwitch } from "./switches.mjs";
import { startAppIdentity } from "./github-app.mjs";
import { bootDurable, durableAfterMergeRunStatus, durableEnabled, durableIssueRunStatus, durablePrPilotRunStatus, ensureAfterMergeWorkflow, ensureDecisionWorkflow, ensurePrPilotWorkflow, mountDurableAdminRoutes, mountDurableRoutes, resolveDecision, runIssueDurably, startDurableSelfTest, wakeDurableFromWebhook } from "./durable.ts";
import { durableWanted } from "./durable-flag.mjs";
import { isPaused, saveWorkInProgress, setPaused } from "./pause.mjs";
import { setDurableIssueRunner } from "./orchestrator.mjs";
import { durablyOwnedItems, mergedAwaitingFollowUp, openPrsAwaitingPilot, ownerRunIsGone, selfTestStatus, waitingForOwner } from "./durable-steps.mjs";
import { findStuckItems } from "./stuck.mjs";
import { setActionSink, setCommentDedupe } from "./github.mjs";
import { readAgentOutputs, readLogs, setIssueLogSink, setLogDirectory } from "./logger.mjs";
import { sendFactoryAlert } from "./alerts.mjs";
import { fetchIssueComments, fetchOpenIssuesByLabel, fetchPrDetails, fetchSingleIssue } from "./github.mjs";
import { backupState, buildInbox, checkCredentials, createWatchdog, digestText, runSelfTest, weeklyReport } from "./ops.mjs";
import { learnRules, openRulesPr } from "./rule-learning.mjs";
import { ruleStoreFor } from "./rule-store.mjs";
import { clearRecentLogs, createLogger, getIssueLogs, getRecentLogs } from "./logger.mjs";
import { loadControlBands, runMaintainCheck } from "./maintain.mjs";
import {
  loadBacklogPlan,
  openPrWorkItems,
  releaseGlobalIssueClaim,
  resolveWipLimit,
  reserveGlobalIssueClaim,
  runFactoryPass,
  selectBootResumeItems,
} from "./orchestrator.mjs";
import { lintPlan } from "./plan-lint.mjs";
import { buildPlannerRuntimeConfig, checkIssueReadiness, confirmUnansweredInstructions, publishPlanToGitHub, runPlannerChatTurn, runResearchAndPlan } from "./planner.mjs";
import { selectModelTier } from "./scheduler.mjs";
import { runManualSecurityReview, SecurityAuditLog } from "./security-gate.mjs";
import { shepherdOpenPrs } from "./shepherd.mjs";
import { LEASE_HOLDER, openStateStore, StateStore } from "./state.mjs";
import { writeJsonAtomic } from "./atomic-file.mjs";
import { isCrossSiteWrite } from "./http-guard.ts";
import { renderControlUiHtml } from "./ui.ts";
import { ensureBaseRepo } from "./worktree.mjs";
import { shouldPoll, webhooksAlive, routeGitHubWebhook, senderMayQueue, verifyGitHubWebhookSignature } from "./webhook.ts";

const logger = createLogger({ service: "verifyx-factory-flue" });
loadCloudflareMcpAuth();
loadAwsMcpAuth();

const quotaReopen = createQuotaReopenScheduler();
const quotaReopenPending = new Set<string>();
let quotaReopenRunning = false;

function applyKnownQuotaResets() {
  const state = getSharedStateStore();
  const health = state.data.driverHealth || {};
  for (const [driver, entry] of Object.entries(health)) {
    if (entry?.status !== "rate_limited") continue;
    // "Resets in 107h" counts from when the message was seen. Read against the current time it moved the reset
    // later on every call, so a quota never came back while this was being called regularly.
    const seenAt = Date.parse(String((entry as { checkedAt?: string }).checkedAt || ""));
    const until = laterQuotaReset(entry.detail, state.data.driverCooldowns?.[driver]?.until, Number.isFinite(seenAt) ? seenAt : Date.now());
    if (!until) continue;
    entry.cooldownUntil = until;
    state.setDriverCooldown(driver, until, "subscription_rate_limit");
  }
}

function armQuotaReopens() {
  applyKnownQuotaResets();
  const state = getSharedStateStore();
  const armed = quotaReopen.sync(state.data.driverCooldowns, (driver) => {
    quotaReopenPending.add(driver);
    void runQuotaReopen();
  });
  if (armed.changed && armed.drivers.length > 0) {
    logger.info("quota_reopen_scheduled", {
      drivers: armed.drivers.map((driver) => ({
        driver,
        at: state.data.driverCooldowns?.[driver]?.until,
      })),
    });
  }
}

// A cooldown set in the middle of a run (a failed login, a CLI that would not start) has no timer yet: arm one
// within a minute, so the CLI is checked when the cooldown ends instead of at the next restart.
setInterval(() => {
  try {
    armQuotaReopens();
  } catch {
    // the next tick tries again
  }
}, 60_000).unref();

async function runQuotaReopen() {
  if (quotaReopenRunning) return;
  quotaReopenRunning = true;
  try {
    while (quotaReopenPending.size > 0) {
      const [driver] = quotaReopenPending;
      quotaReopenPending.delete(driver);
      try {
        logger.info("quota_reopen_probe", { driver });
        const config = loadConfig();
        const focus = getFocusTarget();
        const repoConfig = getRepoConfig(config, focus.repo);
        const basePath = await ensureBaseRepo(config.runtime.reposDir, repoConfig);
        await probeDrivers({
          config,
          state: getSharedStateStore(),
          logger,
          worktreePath: basePath,
          baseRepoPath: basePath,
          drivers: [driver],
        });
      } catch (err) {
        logger.warn("quota_reopen_failed", {
          driver,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } finally {
    quotaReopenRunning = false;
    armQuotaReopens();
  }
}
// Flue's model calls run through the factory's agent CLIs and their OAuth logins (no API keys):
// `useModel("factory-cli/auto")` uses the configured driver failover chain.
setProvider(factoryCliProvider());

// Flue runtime events: surface agent work that did not complete (failed or aborted submissions).
observe((event) => {
  const e = event as { type?: string; outcome?: string; agentName?: string; submissionId?: string; error?: { message?: string } };
  if (e.type === "submission_settled" && e.outcome && e.outcome !== "completed") {
    logger.warn("flue_submission_not_completed", {
      agent: e.agentName,
      submission: e.submissionId,
      outcome: e.outcome,
      error: e.error?.message,
    });
  }
});

const app = new Hono();
// The factory's own GitHub identity, when a GitHub App is configured (otherwise GH_TOKEN as before).
startAppIdentity({ logger });
// Durable per-issue event log: every factory action on GitHub and every warning/error of an issue's pipeline.
setActionSink((e: { repo: string; issue: number; type: string; data: Record<string, unknown> }) => getSharedStateStore().recordEvent(e.repo, e.issue, e.type, e.data));
// Persistent logs on the state volume (survive restarts and rebuilds): <state>/logs/factory-YYYY-MM-DD.jsonl and the
// tail of every agent run under <state>/logs/agents/<issue>/. Read them with /api/logs and /api/debug/issue/:n.
try {
  setLogDirectory(process.env.FACTORY_LOG_DIR || path.join(path.dirname(loadConfig().runtime.stateFile), "logs"));
} catch {
  // logging to files is best effort
}
// One set of counts for the sidebar, nav badges and Build, with the definitions in one place (in pick order).
const ACTIVE_STAGES_FOR_RESUME = ["implementing", "gate_a", "gate_a_passed", "gate_b", "gate_b_rework", "paused_rate_limit"];
app.get("/api/overview", (c) => {
  const items = (getSharedStateStore().listItems?.() || []) as Array<Record<string, any>>;
  const brief = (it: Record<string, any>) => ({ issue: it.issueNumber, title: String(it.title || "").slice(0, 120), stage: it.stage });
  const running = (it: Record<string, any>) => isIssueAlreadyRunning(it.repo, it.issueNumber);
  let inbox: { total?: number; entries?: Array<{ kind?: string }> } = { total: 0, entries: [] };
  try {
    inbox = inboxNow() as typeof inbox;
  } catch {
    // inbox not ready yet
  }
  const kinds: Record<string, number> = {};
  for (const e of inbox.entries || []) kinds[e.kind || "other"] = (kinds[e.kind || "other"] || 0) + 1;
  const total = Number(inbox.total ?? (inbox.entries || []).length) || 0;
  return c.json({
    running: (getLiveAgentsSnapshot().pipelines || []).length,
    waitingToResume: items.filter((it) => !it.deferred && ACTIVE_STAGES_FOR_RESUME.includes(it.stage) && !running(it)).map(brief),
    approved: items.filter((it) => !it.deferred && it.stage === "approved" && !running(it)).map(brief),
    blocked: items.filter((it) => it.stage === "blocked" && !it.deferred).length,
    completed: items.filter((it) => ["deployed", "completed", "merged", "monitoring_deploy", "deploy_skipped"].includes(it.stage)).length,
    needsYou: { total, decisions: kinds.decision || 0, ready: kinds.ready || 0, other: Math.max(0, total - (kinds.decision || 0) - (kinds.ready || 0)) },
  });
});
// /api/logs (below) is Mission Control's live log feed; this reads the persisted daily files.
app.get("/api/logs/history", (c) => {
  const q = c.req.query();
  const records = readLogs({ issue: q.issue ?? null, level: q.level || null, event: q.event || null, since: q.since || null, days: Number(q.days) || 2, limit: Number(q.limit) || 300 });
  return c.json({ count: records.length, records });
});
app.get("/api/debug/issue/:n", async (c) => {
  // Everything needed to debug one issue in one response: its state, timeline events, logs and agent output tails.
  const n = Number(c.req.param("n"));
  const config = loadConfig();
  const rc = getRepoConfig(config, getFocusTarget().repo);
  const repoFull = `${rc.owner}/${rc.name}`;
  const state = getSharedStateStore();
  return c.json({
    issue: n,
    repo: repoFull,
    item: state.getItem(repoFull, n) || null,
    events: state.listEvents(repoFull, n, 200),
    logs: readLogs({ issue: n, days: 3, limit: 400 }),
    agentOutputs: readAgentOutputs(n),
    running: activeRuns.some((r) => (r as unknown as { issueNumber?: number }).issueNumber === n),
  });
});
setCommentDedupe((repo: string, issue: number, hash: string) =>
  getSharedStateStore().listEvents(repo, issue, 100).some((e: { type: string; at: string; data: Record<string, unknown> }) => e.type === "comment" && e.data?.hash === hash && Date.now() - Date.parse(e.at) < 10 * 60_000)
);
setIssueLogSink((record: Record<string, any>) => {
  if (!record.issue || !(record.level === "warn" || record.level === "error" || /claim|gate|pr_|block|checkpoint|stopped|driver_|requeue|merge|deploy|split|decision|already_running|agent_invoke|session|synced|previous_work|groundwork|waiting|paused|interrupt|resum|rebuil|turn_cap|not_started/i.test(String(record.event || "")))) return;
  const repo = record.repo || `${getRepoConfig(loadConfig(), getFocusTarget().repo).owner}/${getRepoConfig(loadConfig(), getFocusTarget().repo).name}`;
  // The fields that explain a record are kept with it (which check, which pull request, what was decided, how long).
  const keep: Record<string, unknown> = { level: record.level, event: record.event };
  for (const k of ["driver", "role", "model", "reason", "error", "check", "passed", "pr", "action", "why", "status", "cycle", "attempt", "durationMs", "evidence", "merged", "behind", "session", "code", "failedCheck", "waitingOn", "files", "repeats"]) {
    if (record[k] !== undefined && record[k] !== null && record[k] !== "") keep[k] = typeof record[k] === "string" ? String(record[k]).slice(0, 400) : record[k];
  }
  getSharedStateStore().recordEvent(repo, Number(record.issue), "log", keep);
});
// Owner actions (approve, close, defer, merge anyway, decide, bulk) change what waits in "Needs you": re-read it,
// and end the issue's durable decision run (when durable workflows are on).
let invalidateInboxRef: () => void = () => {};
for (const route of ["/api/issues/*", "/api/inbox/*"]) {
  app.use(route, async (c, next) => {
    await next();
    if (c.req.method !== "POST") return;
    invalidateInboxRef();
    if (!durableEnabled() || c.res.status >= 400) return;
    const m = c.req.path.match(/^\/api\/(?:issues|inbox)\/(\d+)\/([a-z-]+)$/);
    const rc = getRepoConfig(loadConfig(), getFocusTarget().repo);
    const repoFull = `${rc.owner}/${rc.name}`;
    if (m && m[2] !== "discuss" && m[2] !== "suggest") void resolveDecision(repoFull, Number(m[1]), m[2]);
    if (c.req.path === "/api/inbox/bulk") {
      const body = (await c.req.json().catch(() => ({}))) as { issues?: number[]; action?: string };
      for (const n of body.issues || []) void resolveDecision(repoFull, Number(n), String(body.action || "bulk"));
    }
  });
}
// Durable workflows (Workflow SDK): the SDK's internal routes, its worker, and one decision run per waiting issue.
mountDurableRoutes(app);
mountDurableAdminRoutes(app);
// Windows / Docker Desktop: WSL2 caps the memory Docker can use. Warn once at start-up when it cannot fit the
// configured number of parallel agent containers (FACTORY_WORKER_MEMORY each, plus room for the factory itself).
setTimeout(async () => {
  const info = await runCmd("docker", ["info", "--format", "{{.MemTotal}}"], { timeoutMs: 20_000 }).catch(() => null);
  const total = Number(String(info?.stdout || "").trim());
  if (!info || info.code !== 0 || !Number.isFinite(total) || total <= 0) return;
  const rc = loadConfig().runtime;
  const per = String(rc.workerMemory || "8g").match(/^(\d+(?:\.\d+)?)\s*([gm])?/i);
  const perBytes = per ? Number(per[1]) * (String(per[2] || "g").toLowerCase() === "m" ? 2 ** 20 : 2 ** 30) : 8 * 2 ** 30;
  const needed = (Number(rc.concurrency) || 2) * perBytes + 2 * 2 ** 30;
  if (total < needed) {
    const gb = (b: number) => Math.round(b / 2 ** 30);
    logger.warn("docker_memory_low", { dockerGb: gb(total), neededGb: gb(needed) });
    void sendFactoryAlert({ event: "docker_memory_low", title: `Docker has ${gb(total)} GB; ${gb(needed)} GB is needed for ${rc.concurrency} parallel runs`, detail: "Raise WSL2's memory in %UserProfile%\\.wslconfig (memory=...) and restart Docker Desktop, or lower FACTORY_CONCURRENCY / FACTORY_WORKER_MEMORY." }).catch(() => {});
  }
}, 30_000).unref?.();

// Stuck-stage alerts: an issue that stays in a factory-driven stage past its limit gets one alert and a timeline entry.
const stuckAlerted = new Set<string>();
new Cron("*/10 * * * *", { protect: true }, () => {
  const state = getSharedStateStore();
  for (const s of findStuckItems(state) as Array<{ item: Record<string, any>; stage: string; since: string; minutes: number; limit: number }>) {
    const key = `${s.item.repo}#${s.item.issueNumber}:${s.stage}:${s.since}`;
    if (stuckAlerted.has(key)) continue;
    stuckAlerted.add(key);
    state.recordEvent(s.item.repo, s.item.issueNumber, "stuck", { stage: s.stage, minutes: s.minutes, limit: s.limit });
    void sendFactoryAlert({ event: "stage_stuck", title: `#${s.item.issueNumber} has been in ${s.stage} for ${s.minutes} min (limit ${s.limit})`, detail: String(s.item.title || "") }).catch(() => {});
  }
});
// Alert once when durable workflows stay unavailable for 15 minutes (pipelines run directly meanwhile).
let durableOffSince: number | null = null;
let durableOffAlerted = false;
new Cron("*/5 * * * *", { protect: true }, () => {
  if (!durableWanted() || durableEnabled()) {
    durableOffSince = null;
    durableOffAlerted = false;
    return;
  }
  durableOffSince ??= Date.now();
  if (!durableOffAlerted && Date.now() - durableOffSince > 15 * 60_000) {
    durableOffAlerted = true;
    void sendFactoryAlert({ event: "durable_unavailable", title: "Durable workflows are unavailable", detail: "The workflow engine has not started for 15 minutes (is workflow-postgres running?). Pipelines are running directly meanwhile." }).catch(() => {});
  }
});
(globalThis as Record<string, unknown>).__vfSharedState = getSharedStateStore();

// Leases left by the previous process are dropped before the durable engine starts: it re-delivers interrupted steps
// within a second of starting, and a step that finds its issue still leased gives up as "already running".
let bootClearedLeases = 0;
try {
  bootClearedLeases = getSharedStateStore().clearOrphanLeases({ self: LEASE_HOLDER });
  if (bootClearedLeases > 0) logger.info("orphan_issue_leases_cleared", { count: bootClearedLeases, at: "startup" });
} catch (err) {
  logger.warn("orphan_issue_leases_clear_failed", { error: err instanceof Error ? err.message : String(err) });
}

// Claimed issues run as durable workflow runs once the engine is up (the step calls the pipeline directly, so this
// never recurses); if it cannot start, pipelines keep running directly.
// Worker containers left by the previous process are removed before the engine starts, for the same reason: a
// clean-up that runs after start-up would stop the containers of the steps the engine has just resumed.
const orphanWorkersReaped: Promise<unknown> =
  loadConfig().runtime.executionMode === "docker" && process.env.FACTORY_AUTO_PROBE !== "false"
    ? Promise.race([cleanupOrphanWorkerContainers(logger), new Promise((r) => setTimeout(r, 30_000))]).catch(() => 0)
    : Promise.resolve(0);
const durableBoot: Promise<boolean> = orphanWorkersReaped.then(() => bootDurable(logger, () => setDurableIssueRunner((args: Parameters<typeof runIssueDurably>[0]) => runIssueDurably(args)))).catch((err) => {
  logger.warn("durable_boot_failed", { error: err instanceof Error ? err.message : String(err) });
  return false;
});
app.post("/api/durable/selftest", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { seconds?: number };
  try {
    return c.json({ id: await startDurableSelfTest(Number(body.seconds) || 30) });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 503);
  }
});
app.get("/api/durable/selftest/:id", (c) => c.json(selfTestStatus(c.req.param("id")) || { error: "unknown self-test" }, selfTestStatus(c.req.param("id")) ? 200 : 404));
async function syncDecisionRuns() {
  if (!durableEnabled()) return { started: 0, afterMerge: 0 };
  const rc = getRepoConfig(loadConfig(), getFocusTarget().repo);
  const repoFull = `${rc.owner}/${rc.name}`;
  const state = getSharedStateStore();
  let started = 0;
  for (const it of waitingForOwner(state.listItems?.() || [], repoFull)) {
    if (await ensureDecisionWorkflow(repoFull, it.issueNumber, String(it.title || "")).catch(() => false)) started++;
  }
  // An ownership mark whose run is gone is cleared, so the loops below start a new run (or the regular pass takes over).
  let released = 0;
  for (const { item, kind } of durablyOwnedItems(state.listItems?.() || [], repoFull)) {
    const status = kind === "prPilot" ? await durablePrPilotRunStatus(repoFull, Number(item.prNumber)) : await durableAfterMergeRunStatus(repoFull, item.issueNumber);
    if (!ownerRunIsGone(status)) continue;
    state.upsertItem(repoFull, item.issueNumber, kind === "prPilot" ? { durablePrPilot: false } : { durableAfterMerge: false });
    logger.warn("durable_owner_released", { repo: repoFull, issue: item.issueNumber, pr: item.prNumber, kind, status });
    released++;
  }
  // Merged issues: a durable after-merge run takes over their follow-up (PR Pilot then skips them).
  let afterMerge = 0;
  for (const it of mergedAwaitingFollowUp(state.listItems?.() || [], repoFull)) {
    if (await ensureAfterMergeWorkflow(repoFull, it.issueNumber, Number(it.prNumber)).catch(() => false)) {
      state.upsertItem(repoFull, it.issueNumber, { durableAfterMerge: true });
      afterMerge++;
    }
  }
  // Open factory PRs: a durable PR Pilot run takes over each (the regular pass then skips it).
  let prPilot = 0;
  for (const it of openPrsAwaitingPilot(state.listItems?.() || [], repoFull)) {
    if (await ensurePrPilotWorkflow(repoFull, it.issueNumber, Number(it.prNumber)).catch(() => false)) {
      state.upsertItem(repoFull, it.issueNumber, { durablePrPilot: true });
      prPilot++;
    }
  }
  return { started, afterMerge, prPilot, released };
}
new Cron(process.env.FACTORY_DURABLE_SYNC_SCHEDULE || "*/10 * * * *", { protect: true }, () => void syncDecisionRuns().catch(() => {}));
app.post("/api/durable/decisions/sync", async (c) => c.json({ enabled: durableEnabled(), ...(await syncDecisionRuns()) }));
let shuttingDown = false;

// Cap request bodies before anything reads them (the webhook is internet-facing and is read in full
// before its signature can be checked). GitHub webhook payloads are capped at 25 MB.
app.use("/webhooks/*", bodyLimit({ maxSize: 25 * 1024 * 1024, onError: (c) => c.json({ error: "payload_too_large" }, 413) }));
app.use("/api/*", bodyLimit({ maxSize: 2 * 1024 * 1024, onError: (c) => c.json({ error: "payload_too_large" }, 413) }));
app.use("/agents/*", bodyLimit({ maxSize: 2 * 1024 * 1024, onError: (c) => c.json({ error: "payload_too_large" }, 413) }));

type ShellMessage = {
  ts: string;
  role: "user" | "assistant" | "system";
  text: string;
  driver?: string;
};
type FocusTarget = {
  repo: string;
  epic: number | null;
  focusIssues: number[];
  /** Epics in priority order after the focus epic; when they have nothing to start, any work may fill a slot. */
  epicOrder?: number[];
};

function getFocusFilePath() {
  const config = loadConfig();
  return path.join(path.dirname(config.runtime.stateFile), "focus.json");
}

function getFocusTarget(): FocusTarget {
  const defaultEpic = process.env.FACTORY_EPIC ? Number.parseInt(process.env.FACTORY_EPIC, 10) : null;
  let saved: Partial<FocusTarget> | undefined;
  try {
    const focusPath = getFocusFilePath();
    if (fs.existsSync(focusPath)) {
      saved = JSON.parse(fs.readFileSync(focusPath, "utf8")) as Partial<FocusTarget>;
    }
  } catch {
    // Fall back to env defaults
  }
  return {
    repo: saved?.repo || process.env.FACTORY_REPO || "VerifyX",
    epic: saved && "epic" in saved ? (saved.epic ?? null) : (Number.isInteger(defaultEpic) ? defaultEpic : null),
    focusIssues: Array.isArray(saved?.focusIssues) ? saved.focusIssues : [],
    epicOrder: Array.isArray(saved?.epicOrder) ? saved.epicOrder : [],
  };
}

function setFocusTarget(next: Partial<FocusTarget>): FocusTarget {
  const cur = getFocusTarget();
  const merged: FocusTarget = {
    repo: next.repo ?? cur.repo,
    epic: "epic" in next ? (next.epic ?? null) : cur.epic,
    focusIssues: next.focusIssues ?? cur.focusIssues,
    epicOrder: next.epicOrder ?? cur.epicOrder ?? [],
  };
  const focusPath = getFocusFilePath();
  writeJsonAtomic(focusPath, merged);
  logger.info("factory_focus_updated", merged);
  return merged;
}

const shellHistory: ShellMessage[] = [];
function pushShellMessage(msg: ShellMessage) {
  shellHistory.push(msg);
  if (shellHistory.length > 80) shellHistory.splice(0, shellHistory.length - 80);
}

type ActiveRun = {
  id: string;
  kind: "pass" | "shepherd";
  repo: string;
  epic: number | null;
  issueNumber?: number | null;
  driver: string;
  startedAt: string;
};

const activeRuns: ActiveRun[] = [];
/** Build slots in use: the run list or the live coding pipelines, whichever is larger. */
const pipelineStage = (p: { repo?: string; issueNumber?: number }) => (p?.repo && p?.issueNumber ? (getSharedStateStore().getItem(p.repo, p.issueNumber)?.stage as string | undefined) : undefined);
const busySlots = () => usedBuildSlots({ activeRuns: activeRuns.length, pipelines: getLiveAgentsSnapshot().pipelines, stageOf: pipelineStage });
/** Everything a redeploy would cut off: build slots, running agent CLIs, running check containers. */
const drainNow = () => {
  const snap = getLiveAgentsSnapshot();
  return drainLoad({ activeRuns: activeRuns.length, pipelines: snap.pipelines, workers: snap.workers.length, containers: getSandboxConcurrencyStats().active, stageOf: pipelineStage });
};
function isIssueAlreadyRunning(repoFull: string, issueNumber: number): boolean {
  if (activeRuns.some((r) => r.repo === repoFull && r.issueNumber === issueNumber)) {
    return true;
  }
  const liveSnap = getLiveAgentsSnapshot();
  return liveSnap.pipelines.some((p) => p.repo === repoFull && p.issueNumber === issueNumber);
}

function buildLiveAgentsWithStartingRuns(state: StateStore) {
  syncPipelinesWithTrackedItems(state.listItems());
  const snap = getLiveAgentsSnapshot();
  const pipelines = [...snap.pipelines];
  const seenKeys = new Set(pipelines.map((p) => p.key));
  const activePassRuns = activeRuns.filter((r) => r.kind === "pass");

  // 1. Ensure targeted single-issue runs appear immediately before worktree/GitHub init finishes
  for (const run of activePassRuns) {
    if (!Number.isInteger(run.issueNumber) || !run.issueNumber) continue;
    const key = `${run.repo}#${run.issueNumber}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const tracked = state.getItem(run.repo, run.issueNumber);
    pipelines.push({
      key,
      repo: run.repo,
      issueNumber: run.issueNumber,
      title: tracked?.title || `Starting issue #${run.issueNumber}…`,
      tier: "high",
      phase: "implementing",
      currentStep: "Initializing agent & syncing repo…",
      activeDriver: run.driver && run.driver !== "auto" ? run.driver : undefined,
      startedAt: run.startedAt,
      updatedAt: new Date().toISOString(),
      checks: [],
    });
  }

  // 2. Ensure untargeted "Run Next" passes show a live slot card while scanning the backlog
  const activeCodingPipelines = pipelines.filter((p) => p.phase !== "awaiting_deploy").length;
  let missingStartingSlots = Math.max(0, activePassRuns.length - activeCodingPipelines);
  if (missingStartingSlots > 0) {
    for (const run of activePassRuns) {
      if (missingStartingSlots <= 0) break;
      if (Number.isInteger(run.issueNumber) && run.issueNumber) continue;
      missingStartingSlots -= 1;
      pipelines.push({
        key: `starting-${run.id}`,
        repo: run.repo,
        issueNumber: 0,
        title: run.epic ? `Claiming next issue in Epic #${run.epic}…` : "Claiming next queued issue…",
        tier: "high",
        phase: "implementing",
        currentStep: "Scanning backlog & selecting next issue…",
        activeDriver: run.driver && run.driver !== "auto" ? run.driver : undefined,
        startedAt: run.startedAt,
        updatedAt: new Date().toISOString(),
        checks: [],
      });
    }
  }

  return {
    ...snap,
    pipelines,
  };
}

let slotRefillTimer: ReturnType<typeof setTimeout> | null = null;
let rateLimitRefillTimer: ReturnType<typeof setTimeout> | null = null;

/** After every implementer is rate-limited, wait for the next cooldown (capped) instead of thrashing. */
function scheduleRateLimitSlotRefill(state: StateStore, config: ReturnType<typeof loadConfig>) {
  if (shuttingDown || process.env.FACTORY_CRON_ENABLED !== "true") return;
  if (rateLimitRefillTimer) return;
  const now = Date.now();
  const readyAt = earliestImplementerReadyAt(config, state, now);
  const delayMs = Math.min(
    Math.max(30_000, (readyAt ?? now + 15 * 60_000) - now + 2_000),
    30 * 60_000
  );
  logger.info("rate_limit_slot_refill_scheduled", {
    delaySec: Math.round(delayMs / 1000),
    readyAt: readyAt ? new Date(readyAt).toISOString() : null,
  });
  rateLimitRefillTimer = setTimeout(() => {
    rateLimitRefillTimer = null;
    scheduleImmediateSlotRefill("rate_limit_cooldown_elapsed");
  }, delayMs);
  rateLimitRefillTimer.unref?.();
}

function scheduleImmediateSlotRefill(reason: string, { force = false }: { force?: boolean } = {}) {
  if (isPaused(loadConfig().runtime.stateFile)) return;
  // `force`: an explicit owner signal (an issue labeled factory:queued) starts work even when the cron is off.
  if (shuttingDown || (!force && process.env.FACTORY_CRON_ENABLED !== "true")) return;
  if (slotRefillTimer) return;
  slotRefillTimer = setTimeout(() => {
    slotRefillTimer = null;
    try {
      const config = loadConfig();
      const maxSlots = config.runtime.concurrency || 2;
      const state = getSharedStateStore();
      syncPipelinesWithTrackedItems(state.listItems());
      // Pipelining (default): PRs waiting on CI/review/deploy no longer hold coding slots.
      const reservedForDeploy =
        process.env.FACTORY_WAIT_FOR_PR_DEPLOY === "true"
          ? (getLiveAgentsSnapshot().pipelines || []).filter((p) => p.phase === "awaiting_deploy").length
          : 0;
      const freeSlots = Math.max(0, maxSlots - busySlots() - reservedForDeploy);
      if (freeSlots <= 0) return;

      // No healthy implementer: do not start a pass that would only claim→pause→refill.
      const { healthyPool } = selectDistributedDrivers({ config, state, count: 1, role: "implementer" });
      if (healthyPool.length === 0) {
        logger.info("immediate_slot_refill_deferred_no_healthy_driver", { reason });
        scheduleRateLimitSlotRefill(state, config);
        return;
      }

      const focus = getFocusTarget();
      const repoConfig = getRepoConfig(config, focus.repo || "VerifyX");
      const runEntry: ActiveRun = {
        id: `refill-${Date.now().toString(36)}`,
        kind: "pass",
        repo: `${repoConfig.owner}/${repoConfig.name}`,
        epic: focus.epic,
        driver: "auto",
        startedAt: new Date().toISOString(),
      };
      activeRuns.push(runEntry);
      logger.info("immediate_slot_refill_start", {
        reason,
        repo: runEntry.repo,
        epic: runEntry.epic,
        freeSlots,
        activeRuns: activeRuns.length,
        reservedForDeploy,
        maxSlots,
      });

      void (async () => {
        let processedAny = false;
        let hitRateLimit = false;
        try {
          // Fill every free coding slot in this pass (same as deploy refill), not one-at-a-time.
          const out = await runFactoryPassWatched({
            config,
            repoConfig,
            epicNumber: runEntry.epic,
            requireQueuedLabel: false,
            maxSubtasks: freeSlots,
            concurrency: freeSlots,
            bypassDeployWait: true,
            state: getSharedStateStore(),
            logger,
          });
          hitRateLimit = Boolean((out as { hitRateLimit?: boolean } | undefined)?.hitRateLimit);
          const results = (out as { results?: Array<{ status?: string }> } | undefined)?.results || [];
          // Rate-limit pauses are not "progress" — chaining refill on them caused the interrupt loop.
          processedAny = results.some((r) => r && r.status && r.status !== "rate_limited" && r.status !== "already_running");
        } catch (err) {
          logger.error("immediate_slot_refill_failed", {
            reason,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          const idx = activeRuns.findIndex((r) => r.id === runEntry.id);
          if (idx >= 0) activeRuns.splice(idx, 1);
          if (hitRateLimit) {
            scheduleRateLimitSlotRefill(getSharedStateStore(), config);
          } else if (processedAny) {
            scheduleImmediateSlotRefill("refill_completed");
          }
        }
      })();
    } catch (err) {
      logger.warn("immediate_slot_refill_skipped", {
        reason,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }, 1500);
  slotRefillTimer.unref?.();
}
let sharedStateStore: StateStore | null = null;
function getSharedStateStore() {
  if (!sharedStateStore) {
    sharedStateStore = openStateStore(loadConfig().runtime.stateFile);
  }
  return sharedStateStore;
}

function discoverLoadedSkills() {
  const skillsDir = path.join(FACTORY_ROOT, "skills");
  const list: Array<{ name: string; description: string; source: string }> = [];
  if (fs.existsSync(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const mdPath = path.join(skillsDir, entry.name, "SKILL.md");
      if (!fs.existsSync(mdPath)) continue;
      const raw = fs.readFileSync(mdPath, "utf8");
      const descMatch = raw.match(/^description:\s*(.+)$/m);
      list.push({
        name: entry.name,
        description: descMatch ? descMatch[1].trim().replace(/^["']|["']$/g, "") : "Bundled factory skill",
        source: "bundled",
      });
    }
  }
  list.push({
    name: "cloudflare/skills",
    description: "Official Cloudflare Agent Skills (symlinked into worker containers for Claude, Cursor & Antigravity)",
    source: "worker-image",
  });
  return list;
}

function getConfiguredMcpServers() {
  const cloudflare = cloudflareMcpPublicStatus();
  const aws = awsMcpPublicStatus();
  return [
    {
      name: "cloudflare-docs",
      url: "https://docs.mcp.cloudflare.com/mcp",
      status: "connected",
      auth: "none (public)",
      mode: "docs",
      detail: "Public Cloudflare documentation.",
    },
    {
      name: "playwright",
      url: "stdio://@playwright/mcp (--headless)",
      status: "connected",
      auth: "none (local headless Chromium)",
      mode: "stdio",
      detail: "Local browser tools.",
    },
    {
      name: "cloudflare-api",
      url: cloudflare.url,
      status: cloudflare.status,
      auth: cloudflare.auth,
      login: cloudflare.login,
      mode: cloudflare.mode,
      detail: cloudflare.detail,
      tools: cloudflare.tools,
    },
    {
      name: "aws-mcp",
      url: aws.url,
      status: aws.status,
      auth: aws.auth,
      login: aws.login,
      mode: aws.mode,
      detail: aws.detail,
      tools: aws.tools,
      expiresAt: aws.expiresAt,
      region: aws.region,
    },
  ];
}

// Reject cross-site writes (CSRF) to the control API, with or without FACTORY_API_TOKEN.
for (const guarded of ["/agents/*", "/api/*"]) {
  app.use(guarded, async (c, next) => {
    const crossSite = isCrossSiteWrite(c.req.method, {
      origin: c.req.header("origin"),
      host: c.req.header("host"),
      forwardedHost: c.req.header("x-forwarded-host"),
      secFetchSite: c.req.header("sec-fetch-site"),
    });
    if (crossSite) {
      logger.warn("cross_site_request_blocked", { path: c.req.path, origin: c.req.header("origin") || null });
      return c.json({ error: "cross_site_request_blocked" }, 403);
    }
    return next();
  });
}

// Optional bearer token protection when exposing the local server beyond localhost.
const apiToken = process.env.FACTORY_API_TOKEN || "";
if (apiToken) {
  const tokenBuf = Buffer.from(apiToken, "utf8");
  const requireBearer = async (c: Parameters<Parameters<typeof app.use>[1]>[0], next: () => Promise<void>) => {
    const auth = c.req.header("authorization") || "";
    const provided = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const providedBuf = Buffer.from(provided, "utf8");
    if (providedBuf.length !== tokenBuf.length || !crypto.timingSafeEqual(providedBuf, tokenBuf)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    return next();
  };
  app.use("/agents/*", requireBearer);
  app.use("/api/*", requireBearer);
}

app.get("/healthz", (c) => c.json({ ok: true, runtime: "flue-2.3" }));
// Readiness: stop receiving traffic while draining for shutdown or when state can't be written.
app.get("/readyz", (c) => {
  if (shuttingDown) return c.json({ ready: false, reason: "shutting_down" }, 503);
  try {
    const stateDir = path.dirname(loadConfig().runtime.stateFile);
    fs.mkdirSync(stateDir, { recursive: true });
    fs.accessSync(stateDir, fs.constants.W_OK);
  } catch {
    return c.json({ ready: false, reason: "state_dir_not_writable" }, 503);
  }
  return c.json({ ready: true });
});

app.get("/api/mcp/cloudflare", (c) => c.json(cloudflareMcpPublicStatus()));

app.post("/api/mcp/cloudflare/token", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { token?: string };
  const saved = await saveCloudflareMcpToken(body.token);
  if (!saved.ok) return c.json({ ok: false, error: saved.error }, 400);
  logger.info("cloudflare_mcp_token_saved", { mode: "code" });
  return c.json(saved);
});

app.delete("/api/mcp/cloudflare/token", (c) => {
  const mcp = clearCloudflareMcpToken();
  logger.info("cloudflare_mcp_token_cleared");
  return c.json({ ok: true, mcp });
});

app.post("/api/mcp/cloudflare/probe", async (c) => {
  const probed = await probeCloudflareMcp();
  logger.info("cloudflare_mcp_probe", { ok: probed.ok, codeMode: probed.codeMode });
  return c.json({ ok: probed.ok, mcp: cloudflareMcpPublicStatus() });
});

app.post("/api/mcp/cloudflare/oauth/start", async (c) => {
  const redirectUri = cloudflareOAuthRedirectUri(
    c.req.url,
    c.req.header("x-forwarded-proto") || "",
    c.req.header("x-forwarded-host") || "",
  );
  const started = await startCloudflareMcpOAuth({ redirectUri });
  if (!started.ok) return c.json(started, 400);
  logger.info("cloudflare_mcp_oauth_start");
  return c.json(started);
});

app.get("/api/mcp/aws", (c) => c.json(awsMcpPublicStatus()));

app.post("/api/mcp/aws/token", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { token?: string; region?: string };
  const saved = await saveAwsMcpToken(body.token, { region: body.region });
  if (!saved.ok) return c.json({ ok: false, error: saved.error }, 400);
  logger.info("aws_mcp_token_saved", { mode: "code" });
  return c.json(saved);
});

app.delete("/api/mcp/aws/token", (c) => {
  const mcp = clearAwsMcpToken();
  logger.info("aws_mcp_token_cleared");
  return c.json({ ok: true, mcp });
});

app.post("/api/mcp/aws/probe", async (c) => {
  const probed = await probeAwsMcp();
  logger.info("aws_mcp_probe", { ok: probed.ok, codeMode: probed.codeMode });
  return c.json({ ok: probed.ok, mcp: awsMcpPublicStatus() });
});

app.post("/api/mcp/aws/oauth/start", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { region?: string };
  const redirectUri = awsOAuthRedirectUri(
    c.req.url,
    c.req.header("x-forwarded-proto") || "",
    c.req.header("x-forwarded-host") || "",
  );
  const started = await startAwsMcpOAuth({ redirectUri, region: body.region });
  if (!started.ok) return c.json(started, 400);
  logger.info("aws_mcp_oauth_start");
  return c.json(started);
});

app.get("/oauth/aws/callback", async (c) => {
  const result = await completeAwsMcpOAuth({
    code: c.req.query("code") || "",
    state: c.req.query("state") || "",
  });
  const title = result.ok ? "AWS code mode connected" : "AWS sign-in failed";
  const message = result.ok
    ? "The short-lived token is saved and will be refreshed while the sign-in session lasts. You can close this window."
    : result.error || "Sign-in failed.";
  logger.info("aws_mcp_oauth_callback", { ok: result.ok });
  return c.html(`<!doctype html><html><body style="font-family:sans-serif;background:#0f172a;color:#e2e8f0;padding:32px">
<h1>${title}</h1><p>${String(message).replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[ch] || ch)}</p>
</body></html>`);
});

app.get("/oauth/cloudflare/callback", async (c) => {
  const result = await completeCloudflareMcpOAuth({
    code: c.req.query("code") || "",
    state: c.req.query("state") || "",
  });
  const title = result.ok ? "Cloudflare code mode connected" : "Cloudflare sign-in failed";
  const message = result.ok
    ? "The token is saved. Factory workers can use search() and execute() to troubleshoot. You can close this window."
    : result.error || "Sign-in failed.";
  logger.info("cloudflare_mcp_oauth_callback", { ok: result.ok });
  return c.html(`<!doctype html><html><body style="font-family:sans-serif;background:#0f172a;color:#e2e8f0;padding:32px">
<h1>${title}</h1><p>${String(message).replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[ch] || ch)}</p>
</body></html>`);
});

const WEB_DIST_DIR = path.join(FACTORY_ROOT, "dist", "web");

app.get("/assets/*", (c) => {
  const rel = c.req.path.replace(/^\/+/, "");
  const filePath = path.resolve(WEB_DIST_DIR, rel);
  if (!filePath.startsWith(WEB_DIST_DIR) || !fs.existsSync(filePath)) {
    return c.notFound();
  }
  const ext = path.extname(filePath).toLowerCase();
  const mime =
    ext === ".js" || ext === ".mjs"
      ? "application/javascript; charset=utf-8"
      : ext === ".css"
        ? "text/css; charset=utf-8"
        : ext === ".svg"
          ? "image/svg+xml"
          : "application/octet-stream";
  return c.body(fs.readFileSync(filePath), 200, {
    "content-type": mime,
    "cache-control": "public, max-age=31536000, immutable",
  });
});

app.get("/", (c) => {
  const reactIndex = path.join(WEB_DIST_DIR, "index.html");
  if (fs.existsSync(reactIndex)) {
    return c.html(fs.readFileSync(reactIndex, "utf8"));
  }
  return c.html(
    renderControlUiHtml({
      defaultRepo: process.env.FACTORY_REPO || "VerifyX",
      defaultEpic: process.env.FACTORY_EPIC || "541",
    })
  );
});

app.get("/api/status", async (c) => {
  await ensureCloudflareMcpAccessToken().catch(() => "");
  await ensureAwsMcpAccessToken().catch(() => "");
  const config = loadConfig();
  const state = getSharedStateStore();
  state.pruneExpiredCooldowns();
  const focus = getFocusTarget();
  return c.json({
    executionMode: config.runtime.executionMode,
    mergePolicy: config.mergePolicy.mode,
    directorModel: process.env.FLUE_DIRECTOR_MODEL || "factory-cli/auto",
    inboxCount: (() => {
      try {
        return inboxNow().total;
      } catch {
        return 0;
      }
    })(),
    coordinator: (() => {
      const repoCfg = getRepoConfig(config, focus.repo || "VerifyX");
      return { running: coordinatorRunning, ...(coordinatorStatus(config.runtime.stateFile, `${repoCfg.owner}/${repoCfg.name}`) || {}) };
    })(),
    rules: (() => {
      try {
        return rulesSummary({ repoConfig: getRepoConfig(config, focus.repo || "VerifyX"), stateFile: config.runtime.stateFile });
      } catch {
        return null;
      }
    })(),
    rulesPending: (() => {
      try {
        const repoCfg = getRepoConfig(config, focus.repo || "VerifyX");
        return ruleStoreFor(config.runtime.stateFile).list(`${repoCfg.owner}/${repoCfg.name}`).filter((p: { status: string }) => p.status === "pending").length;
      } catch {
        return 0;
      }
    })(),
    // Work-in-progress limit: new issues wait while this many PRs are open or awaiting deploy.
    wip: (() => {
      const repoCfg = getRepoConfig(config, focus.repo || "VerifyX");
      const open = openPrWorkItems(state, `${repoCfg.owner}/${repoCfg.name}`).map((it: Record<string, any>) => ({
        issue: it.issueNumber,
        pr: it.prNumber ?? null,
        stage: it.stage,
        title: it.title || "",
      }));
      return { limit: resolveWipLimit(config.runtime.concurrency || 2), repo: `${repoCfg.owner}/${repoCfg.name}`, open };
    })(),
    focus,
    cron: {
      enabled: process.env.FACTORY_CRON_ENABLED === "true",
      direct: process.env.FACTORY_CRON_DIRECT === "true",
      schedule: process.env.FACTORY_CRON_SCHEDULE || "*/10 * * * *",
      repo: focus.repo,
      epic: focus.epic ? String(focus.epic) : "",
    },
    activeRun: activeRuns[0] || null,
    activeRuns,
    concurrency: config.runtime.concurrency || 2,
    drivers: {
      implementer: `${config.runtime.implementerDriver} -> ${config.runtime.implementerFailover}`,
      verifier: `${config.runtime.verifierDriver} -> ${config.runtime.verifierFailover}`,
    },
    models: config.runtime.models,
    skills: discoverLoadedSkills(),
    mcp: getConfiguredMcpServers(),
    liveAgents: buildLiveAgentsWithStartingRuns(state),
    driverHealth: (state.data as Record<string, unknown>).driverHealth || {},
    cooldowns: state.data.driverCooldowns,
    // `running`: an agent or pipeline is actually working on it (an "implementing" item without one is waiting to resume).
    items: state.listItems().map((it: Record<string, any>) => ({ ...it, running: isIssueAlreadyRunning(it.repo, it.issueNumber) })),
  });
});

app.get("/api/epics", async (c) => {
  try {
    const config = loadConfig();
    const repoKey = c.req.query("repo") || getFocusTarget().repo;
    const repoConfig = getRepoConfig(config, repoKey);
    const epics = await fetchOpenEpics(repoConfig.owner, repoConfig.name);
    return c.json({
      repo: `${repoConfig.owner}/${repoConfig.name}`,
      focus: getFocusTarget(),
      epics,
    });
  } catch (err) {
    logger.error("api_epics_failed", { error: err instanceof Error ? err.message : String(err) });
    return c.json({ error: "Failed to fetch open epics" }, 500);
  }
});

app.post("/api/focus", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    repo?: string;
    epic?: number | string | null;
    issues?: number[];
    epicOrder?: number[];
  };
  const epicNum =
    body.epic === null || body.epic === ""
      ? null
      : body.epic !== undefined
        ? Number.parseInt(String(body.epic), 10)
        : undefined;
  const focus = setFocusTarget({
    ...(body.repo ? { repo: body.repo } : {}),
    ...(epicNum !== undefined ? { epic: Number.isInteger(epicNum) ? epicNum : null } : {}),
    ...(Array.isArray(body.issues) ? { focusIssues: body.issues.filter((n) => Number.isInteger(n)) } : {}),
    ...(Array.isArray(body.epicOrder) ? { epicOrder: body.epicOrder.map(Number).filter((n) => Number.isInteger(n) && n > 0) } : {}),
  });
  pushShellMessage({
    ts: new Date().toISOString(),
    role: "system",
    text: `Active focus updated -> repo: ${focus.repo}, epic: ${focus.epic ? "#" + focus.epic : "all queued"}${focus.focusIssues.length ? ", pinned issues: #" + focus.focusIssues.join(", #") : ""}.`,
  });
  return c.json({ ok: true, focus });
});

app.get("/api/logs", (c) => {
  const limit = Number.parseInt(c.req.query("limit") || "150", 10);
  return c.json({
    activeRun: activeRuns[0] || null,
    activeRuns,
    logs: getRecentLogs(Number.isFinite(limit) ? limit : 150),
  });
});

app.get("/api/pipelines/:issue/logs", (c) =>
  c.json({ logs: getIssueLogs(c.req.param("issue"), Number(c.req.query("limit")) || 400) })
);

// Learned rules: proposals from recent findings, approval, and a PR that commits them to the repo.
const ruleLearning: { running: boolean; lastRunAt: string | null; lastResult: unknown } = { running: false, lastRunAt: null, lastResult: null };

async function runRuleLearning(repoKey: string, reason: string) {
  if (ruleLearning.running) return { started: false, reason: "a learning run is already in progress" };
  const config = loadConfig();
  const repoConfig = getRepoConfig(config, repoKey);
  ruleLearning.running = true;
  ruleLearning.lastRunAt = new Date().toISOString();
  void learnRules({ config, repoConfig, state: getSharedStateStore(), logger: logger.child({ purpose: "rule_learning", reason }) })
    .then((result) => {
      ruleLearning.lastResult = result;
    })
    .catch((err) => {
      ruleLearning.lastResult = { error: err instanceof Error ? err.message : String(err) };
    })
    .finally(() => {
      ruleLearning.running = false;
    });
  return { started: true };
}

app.get("/api/rules", (c) => {
  const config = loadConfig();
  const repoConfig = getRepoConfig(config, c.req.query("repo") || getFocusTarget().repo);
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const store = ruleStoreFor(config.runtime.stateFile);
  return c.json({
    repo: repoFull,
    proposals: store.list(repoFull).map((p: Record<string, any>) => ({ ...p, effect: p.status === "approved" ? store.effect(p) : null })),
    stats: store.stats(repoFull),
    overrides: store.overridesFor(repoFull),
    autoRetired: (store.data.autoRetired || []).filter((r: Record<string, any>) => r.repo === repoFull),
    learning: ruleLearning,
    since: store.cursor(repoFull),
  });
});

app.post("/api/rules/learn", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { repo?: string };
  return c.json(await runRuleLearning(body.repo || getFocusTarget().repo, "manual"), 202);
});

app.post("/api/rules/pr", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { repo?: string };
  const config = loadConfig();
  try {
    return c.json(await openRulesPr({ config, repoConfig: getRepoConfig(config, body.repo || getFocusTarget().repo) }));
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

app.post("/api/rules/:id", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { status?: string; title?: string; rule?: string; paths?: string[]; severity?: string };
  const updated = ruleStoreFor(loadConfig().runtime.stateFile).decide(c.req.param("id"), body as never);
  return updated ? c.json(updated) : c.json({ error: "Unknown rule or status" }, 400);
});

app.post("/api/logs/clear", (c) => {
  clearRecentLogs();
  return c.json({ ok: true });
});

app.post("/api/drivers/probe", async (c) => {
  try {
    const config = loadConfig();
    const focus = getFocusTarget();
    const repoConfig = getRepoConfig(config, focus.repo);
    const basePath = await ensureBaseRepo(config.runtime.reposDir, repoConfig);
    const state = getSharedStateStore();
    const health = await probeDrivers({
      config,
      state,
      logger,
      worktreePath: basePath,
      baseRepoPath: basePath,
    });
    armQuotaReopens();
    return c.json({ ok: true, driverHealth: health, cooldowns: state.data.driverCooldowns });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error("driver_probe_failed", { error: msg });
    return c.json({ error: msg }, 500);
  }
});

const SUBSCRIPTION_DRIVERS = new Set(["claude", "antigravity", "cursor", "devin"]);

app.post("/api/drivers/cooldown/clear", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { driver?: string };
  const requested = String(body.driver || "all").trim().toLowerCase();
  if (requested !== "all" && !SUBSCRIPTION_DRIVERS.has(requested)) {
    return c.json({ error: `Unknown subscription "${requested}"` }, 400);
  }
  const state = getSharedStateStore();
  const names =
    requested === "all" ? Object.keys(state.data.driverCooldowns || {}) : [requested];
  const cleared = state.clearDriverCooldowns(names);
  logger.info("driver_cooldown_cleared", { requested, cleared });
  state.pruneExpiredCooldowns();
  return c.json({
    ok: true,
    cleared,
    cooldowns: state.data.driverCooldowns,
    driverHealth: (state.data as { driverHealth?: unknown }).driverHealth || {},
  });
});

app.post("/api/run", async (c) => {
  const config = loadConfig();
  const maxSlots = config.runtime.concurrency || 2;
  if (busySlots() >= maxSlots) {
    return c.json({ error: `All ${maxSlots} parallel slots are busy`, activeRuns }, 409);
  }
  const body = (await c.req.json().catch(() => ({}))) as {
    repo?: string;
    epic?: number | string | null;
    maxSubtasks?: number;
    driver?: string;
    ignoreWipLimit?: boolean;
  };
  const repoKey = body.repo || process.env.FACTORY_REPO || "VerifyX";
  // Say why nothing would start (open PRs fill the limit), so the owner can decide to start anyway.
  if (!body.ignoreWipLimit) {
    const wipRepo = getRepoConfig(config, repoKey);
    const open = openPrWorkItems(getSharedStateStore(), `${wipRepo.owner}/${wipRepo.name}`);
    const limit = resolveWipLimit(config.runtime.concurrency || 2);
    if (limit > 0 && open.length >= limit) {
      return c.json(
        {
          error: "waiting_on_open_prs",
          limit,
          open: open.map((it: Record<string, any>) => ({ issue: it.issueNumber, pr: it.prNumber ?? null, stage: it.stage })),
        },
        409
      );
    }
  }
  const epicNum = body.epic != null && body.epic !== "" ? Number.parseInt(String(body.epic), 10) : null;
  const maxSubtasks = Number.isFinite(Number(body.maxSubtasks))
    ? Math.max(1, Number(body.maxSubtasks))
    : 1;
  const selectedDriver = String(body.driver || "auto").trim().toLowerCase();

  const repoConfig = getRepoConfig(config, repoKey);
  const runEntry: ActiveRun = {
    id: `run-${Date.now().toString(36)}`,
    kind: "pass",
    repo: `${repoConfig.owner}/${repoConfig.name}`,
    epic: Number.isInteger(epicNum) ? epicNum : null,
    driver: selectedDriver,
    startedAt: new Date().toISOString(),
  };
  activeRuns.push(runEntry);

  const runConfig =
    selectedDriver !== "auto"
      ? {
          ...config,
          runtime: {
            ...config.runtime,
            implementerDriver: selectedDriver,
            implementerFailover: [config.runtime.implementerDriver, config.runtime.implementerFailover]
              .filter(Boolean)
              .join(","),
          },
        }
      : config;

  void (async () => {
    try {
      const state = getSharedStateStore();
      logger.info("manual_pass_start", {
        repo: repoKey,
        epic: runEntry.epic,
        maxSubtasks,
        driver: selectedDriver,
        slot: activeRuns.length,
      });
      await runFactoryPassWatched({
        config: runConfig,
        repoConfig,
        epicNumber: runEntry.epic,
        requireQueuedLabel: false,
        maxSubtasks,
        concurrency: 1,
        ignoreWipLimit: Boolean(body.ignoreWipLimit),
        state,
        logger,
      });
    } catch (err) {
      logger.error("manual_pass_failed", { error: err instanceof Error ? err.message : String(err) });
    } finally {
      const idx = activeRuns.findIndex((r) => r.id === runEntry.id);
      if (idx >= 0) activeRuns.splice(idx, 1);
      scheduleImmediateSlotRefill("manual_pass_done");
    }
  })();

  return c.json({ accepted: true, activeRun: runEntry, activeRuns }, 202);
});

app.post("/api/shepherd", async (c) => {
  const config = loadConfig();
  const body = (await c.req.json().catch(() => ({}))) as { repo?: string };
  const repoKey = body.repo || process.env.FACTORY_REPO || "VerifyX";
  const repoConfig = getRepoConfig(config, repoKey);
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  if (activeRuns.some((r) => r.kind === "shepherd" && r.repo === repoFull)) {
    return c.json({ error: `PR Pilot is already running for ${repoFull}`, activeRuns }, 409);
  }
  const runEntry: ActiveRun = {
    id: `shep-${Date.now().toString(36)}`,
    kind: "shepherd",
    repo: repoFull,
    epic: null,
    driver: "auto",
    startedAt: new Date().toISOString(),
  };
  activeRuns.push(runEntry);

  void (async () => {
    let deployed = false;
    try {
      const state = getSharedStateStore();
      logger.info("manual_shepherd_start", { repo: repoKey });
      const outcomes = await shepherdOpenPrs({ config, repoConfig, state, logger });
      deployed = outcomes.some((outcome) => outcome.action === "deployed");
      logger.info("manual_shepherd_complete", { repo: repoKey, count: outcomes.length, deployed });
    } catch (err) {
      logger.error("manual_shepherd_failed", { error: err instanceof Error ? err.message : String(err) });
    } finally {
      const idx = activeRuns.findIndex((r) => r.id === runEntry.id);
      if (idx >= 0) activeRuns.splice(idx, 1);
    }
    if (deployed) await refillAfterDeploy(repoKey);
  })();

  return c.json({ accepted: true, activeRun: runEntry, activeRuns }, 202);
});

function isPlainRetry(comment: string | undefined) {
  const text = String(comment || "").trim();
  return !text || /^approved to proceed\.?$/i.test(text);
}

async function submitOwnerApproval({
  repoKey,
  issueNumber,
  comment,
  triggerRun = false,
}: {
  repoKey: string;
  issueNumber: number;
  comment: string;
  triggerRun?: boolean;
}) {
  const config = loadConfig();
  const repoConfig = getRepoConfig(config, repoKey);
  const state = getSharedStateStore();
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;

  const body = comment.trim()
    ? `### Owner Approval (via Mission Control)\n\n${comment.trim()}`
    : "### Owner Approval (via Mission Control)\n\nApproved to proceed.";

  await commentOnIssue(repoConfig.owner, repoConfig.name, issueNumber, body);
  // The owner's instructions are a learning signal too (what the factory got wrong, how to do it).
  if (comment.trim() && config.runtime.stateFile) {
    new LessonsAndEvalsStore(path.join(path.dirname(config.runtime.stateFile), "lessons.json")).addLesson(`${repoConfig.owner}/${repoConfig.name}`, {
      source: "owner_instruction",
      rule: `Owner on #${issueNumber}: ${comment.trim().replace(/\s+/g, " ").slice(0, 400)}`,
      issueNumber,
    });
  }
  await editIssueLabels(repoConfig.owner, repoConfig.name, issueNumber, {
    remove: [config.labels.needsApproval, config.labels.blocked],
    // Approving a research proposal lets the factory write the design document.
    ...(hasResearchProposal(config.runtime.stateFile, repoFull, issueNumber) ? { add: ["research-approved"] } : {}),
  });

  const prevItem = state.getItem(repoFull, issueNumber);
  if (prevItem?.prNumber && prevItem?.stage === "blocked" && prevItem?.escalated && isPlainRetry(comment)) {
    // The strongest model already failed on this PR: a decision is needed, not another plain retry.
    throw new Error("A retry with the strongest model already failed for this PR. Add instructions (what to change or decide) and approve again.");
  }
  state.upsertItem(repoFull, issueNumber, {
    stage: prevItem?.prNumber ? "pr_open" : "approved",
    shepherdRetries: 0,
    // The owner's retry gives the PR fixer a fresh daily budget.
    prFixRuns: [],
    // A retried PR that still conflicts is rebuilt on the latest main rather than patched again.
    retriedByOwner: Boolean(prevItem?.prNumber),
    // The owner decided: the repeat-failure stop and its history start over.
    stopRepeating: false,
    failures: [],
    // A plain retry of a blocked PR runs once with the strongest model; instructions reset it.
    escalated: Boolean(prevItem?.prNumber && prevItem?.stage === "blocked" && isPlainRetry(comment)),
    fixRejections: [],
    reason: "",
  });
  logger.info("owner_approval_submitted", { repo: repoFull, issue: issueNumber, triggerRun });

  const existingItem = state.getItem(repoFull, issueNumber);
  const preferredDriver = existingItem?.lastDriver || config.runtime.implementerDriver;
  const preferredFailover = [config.runtime.implementerDriver, config.runtime.implementerFailover]
    .filter(Boolean)
    .join(",");

  const maxSlots = config.runtime.concurrency || 2;
  let runStarted = false;
  if (triggerRun && busySlots() < maxSlots && !isIssueAlreadyRunning(repoFull, issueNumber) && reserveGlobalIssueClaim(repoFull, issueNumber)) {
    const focus = getFocusTarget();
    const runEntry: ActiveRun = {
      id: `appr-${Date.now().toString(36)}`,
      kind: "pass",
      repo: repoFull,
      epic: focus.epic,
      issueNumber,
      driver: preferredDriver,
      startedAt: new Date().toISOString(),
    };
    activeRuns.push(runEntry);
    runStarted = true;
    void (async () => {
      try {
        const resumeConfig = {
          ...config,
          runtime: {
            ...config.runtime,
            implementerDriver: preferredDriver,
            implementerFailover: preferredFailover,
          },
        };
        await runFactoryPassWatched({
          config: resumeConfig,
          repoConfig,
          epicNumber: runEntry.epic,
          requireQueuedLabel: false,
          maxSubtasks: 1,
          concurrency: 1,
          bypassDeployWait: true,
          targetIssueNumber: issueNumber,
          state: getSharedStateStore(),
          logger,
        });
      } catch (err) {
        logger.error("approval_pass_failed", { error: err instanceof Error ? err.message : String(err) });
      } finally {
        releaseGlobalIssueClaim(repoFull, issueNumber);
        const idx = activeRuns.findIndex((r) => r.id === runEntry.id);
        if (idx >= 0) activeRuns.splice(idx, 1);
        scheduleImmediateSlotRefill("approval_pass_done");
      }
    })();
  }

  return { ok: true, repo: repoFull, issue: issueNumber, driver: preferredDriver, runStarted };
}

async function refillAfterDeploy(repoKey: string) {
  const config = loadConfig();
  const maxSlots = config.runtime.concurrency || 2;
  const freeSlots = Math.max(0, maxSlots - busySlots());
  if (freeSlots <= 0) {
    logger.info("deploy_refill_slots_full", { repo: repoKey, maxSlots });
    return;
  }
  const focus = getFocusTarget();
  const repoConfig = getRepoConfig(config, repoKey || focus.repo);
  const runEntry: ActiveRun = {
    id: `deploy-refill-${Date.now().toString(36)}`,
    kind: "pass",
    repo: `${repoConfig.owner}/${repoConfig.name}`,
    epic: focus.epic,
    driver: "auto",
    startedAt: new Date().toISOString(),
  };
  activeRuns.push(runEntry);
  try {
    logger.info("deploy_refill_start", { repo: repoKey, freeSlots, epic: focus.epic });
    await runFactoryPassWatched({
      config,
      repoConfig,
      epicNumber: focus.epic,
      requireQueuedLabel: false,
      maxSubtasks: freeSlots,
      concurrency: freeSlots,
      bypassDeployWait: true,
      state: getSharedStateStore(),
      logger,
    });
  } catch (err) {
    logger.error("deploy_refill_failed", { error: err instanceof Error ? err.message : String(err) });
  } finally {
    const idx = activeRuns.findIndex((r) => r.id === runEntry.id);
    if (idx >= 0) activeRuns.splice(idx, 1);
  }
}

// Event-driven PR shepherd: webhooks and the in-flight poll request a run; bursts coalesce into
// one run per repo and never overlap, so PR/CI/deploy changes are handled within seconds.
const shepherdRunners = new Map<string, ReturnType<typeof createCoalescingRunner>>();

const SLOT_FREEING_ACTIONS = new Set(["deployed", "deploy_skipped", "no_deploy_workflow", "deploy_timeout", "pr_closed", "rebuilt_on_main"]);

function requestShepherd(repoKey: string, reason: string) {
  if (shuttingDown) return;
  const config = loadConfig();
  let repoConfig: ReturnType<typeof getRepoConfig>;
  try {
    repoConfig = getRepoConfig(config, repoKey);
  } catch {
    return;
  }
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  let runner = shepherdRunners.get(repoFull);
  if (!runner) {
    runner = createCoalescingRunner({
      debounceMs: Number.parseInt(process.env.FACTORY_SHEPHERD_DEBOUNCE_MS || "2000", 10) || 2000,
      run: (reasons) => runEventShepherd(repoConfig, reasons),
      onError: (err) =>
        logger.error("event_shepherd_failed", { repo: repoFull, error: err instanceof Error ? err.message : String(err) }),
    });
    shepherdRunners.set(repoFull, runner);
  }
  runner.request(reason);
}

async function runEventShepherd(repoConfig: ReturnType<typeof getRepoConfig>, reasons: string[]) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  if (activeRuns.some((r) => r.kind === "shepherd" && r.repo === repoFull)) {
    // A manual or cron PR Pilot run is already active; look again once it has had time to finish.
    setTimeout(() => requestShepherd(repoConfig.name, "retry_after_busy"), 15_000).unref();
    return;
  }
  const runEntry: ActiveRun = {
    id: `evt-shep-${Date.now().toString(36)}`,
    kind: "shepherd",
    repo: repoFull,
    epic: null,
    driver: "auto",
    startedAt: new Date().toISOString(),
  };
  activeRuns.push(runEntry);
  let deployed = false;
  try {
    const outcomes = await shepherdOpenPrs({ config: loadConfig(), repoConfig, state: getSharedStateStore(), logger });
    // Any outcome that frees a work-in-progress slot starts the next issue now, not at the next cron tick.
    deployed = outcomes.some((outcome) => SLOT_FREEING_ACTIONS.has(outcome.action));
    logger.info("event_shepherd_complete", { repo: repoFull, reasons: reasons.slice(0, 5), count: outcomes.length, deployed });
  } finally {
    const idx = activeRuns.findIndex((r) => r.id === runEntry.id);
    if (idx >= 0) activeRuns.splice(idx, 1);
  }
  if (deployed) await refillAfterDeploy(repoConfig.name);
}

app.post("/api/issues/:number/defer", async (c) => {
  const issueNumber = Number.parseInt(c.req.param("number"), 10);
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
    return c.json({ error: "Invalid issue number" }, 400);
  }
  const body = (await c.req.json().catch(() => ({}))) as { repo?: string; deferred?: boolean };
  const deferred = body.deferred !== false;
  const config = loadConfig();
  const focus = getFocusTarget();
  const repoKey = body.repo || focus.repo || "VerifyX";
  const repoConfig = getRepoConfig(config, repoKey);
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const state = getSharedStateStore();
  const item = state.upsertItem(repoFull, issueNumber, {
    deferred,
    deferredAt: deferred ? new Date().toISOString() : null,
  });
  logger.info(deferred ? "issue_deferred" : "issue_defer_cleared", { repo: repoFull, issue: issueNumber });
  return c.json({ ok: true, item });
});

app.post("/api/issues/:number/resume", async (c) => {
  const issueNumber = Number.parseInt(c.req.param("number"), 10);
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
    return c.json({ error: "Invalid issue number" }, 400);
  }
  const body = (await c.req.json().catch(() => ({}))) as {
    repo?: string;
    epic?: number | string | null;
    driver?: string;
  };
  try {
    const config = loadConfig();
    const maxSlots = config.runtime.concurrency || 2;
    if (busySlots() >= maxSlots) {
      return c.json({ error: `All ${maxSlots} parallel slots are currently busy` }, 409);
    }

    const focus = getFocusTarget();
    const repoKey = body.repo || focus.repo || "VerifyX";
    const repoConfig = getRepoConfig(config, repoKey);
    const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
    if (isIssueAlreadyRunning(repoFull, issueNumber) || !reserveGlobalIssueClaim(repoFull, issueNumber)) {
      return c.json({ error: `Issue #${issueNumber} is already running in an active pipeline` }, 409);
    }
    const epicNum =
      body.epic !== undefined && body.epic !== null && body.epic !== ""
        ? Number.parseInt(String(body.epic), 10)
        : focus.epic;

    const selectedDriver = String(body.driver || "auto").toLowerCase();
    const allDrivers = ["claude", "antigravity", "cursor", "devin"];
    const resumeConfig =
      selectedDriver !== "auto" && allDrivers.includes(selectedDriver)
        ? {
            ...config,
            runtime: {
              ...config.runtime,
              implementerDriver: selectedDriver,
              implementerFailover: allDrivers.filter((d) => d !== selectedDriver).join(","),
              driverPinned: true,
            },
          }
        : config;

    // Reserve the slot synchronously before any async GitHub calls to prevent
    // concurrent resume clicks or boot-resume races from double-booking an issue
    // or exceeding maxSlots.
    const runEntry: ActiveRun = {
      id: `run-${Date.now().toString(36)}`,
      kind: "pass",
      repo: repoFull,
      epic: Number.isInteger(epicNum) ? epicNum : null,
      issueNumber,
      driver: selectedDriver,
      startedAt: new Date().toISOString(),
    };
    activeRuns.push(runEntry);

    try {
      // Clear stale in-progress / blocked labels so loadBacklogPlan picks up this issue cleanly
      await editIssueLabels(repoConfig.owner, repoConfig.name, issueNumber, {
        remove: [config.labels.inProgress, config.labels.blocked],
      });
    } catch (labelErr) {
      releaseGlobalIssueClaim(repoFull, issueNumber);
      const idx = activeRuns.findIndex((r) => r.id === runEntry.id);
      if (idx >= 0) activeRuns.splice(idx, 1);
      throw labelErr;
    }

    logger.info("owner_issue_resumed", { repo: repoFull, issue: issueNumber, driver: selectedDriver });

    void (async () => {
      try {
        await runFactoryPassWatched({
          config: resumeConfig,
          repoConfig,
          epicNumber: runEntry.epic,
          requireQueuedLabel: false,
          maxSubtasks: 1,
          concurrency: 1,
          bypassDeployWait: true,
          targetIssueNumber: issueNumber,
          state: getSharedStateStore(),
          logger,
        });
      } catch (err) {
        logger.error("resume_pass_failed", { issue: issueNumber, error: err instanceof Error ? err.message : String(err) });
      } finally {
        releaseGlobalIssueClaim(repoFull, issueNumber);
        const idx = activeRuns.findIndex((r) => r.id === runEntry.id);
        if (idx >= 0) activeRuns.splice(idx, 1);
        scheduleImmediateSlotRefill("resume_pass_done");
      }
    })();

    return c.json({ ok: true, repo: repoFull, issue: issueNumber, runEntry }, 202);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error("owner_issue_resume_failed", { issue: issueNumber, error: msg });
    return c.json({ error: msg }, 500);
  }
});

app.post("/api/issues/:number/close", async (c) => {
  const issueNumber = Number.parseInt(c.req.param("number"), 10);
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
    return c.json({ error: "Invalid issue number" }, 400);
  }
  const body = (await c.req.json().catch(() => ({}))) as {
    repo?: string;
    comment?: string;
    runNext?: boolean;
  };
  try {
    const config = loadConfig();
    const focus = getFocusTarget();
    const repoKey = body.repo || focus.repo || "VerifyX";
    const repoConfig = getRepoConfig(config, repoKey);
    const repoFull = `${repoConfig.owner}/${repoConfig.name}`;

    await editIssueLabels(repoConfig.owner, repoConfig.name, issueNumber, {
      remove: [
        config.labels.blocked,
        config.labels.inProgress,
        config.labels.needsApproval,
        config.labels.queued,
      ],
    });
    const closeMsg = body.comment?.trim()
      ? `### Closed via Mission Control\n\n${body.comment.trim()}`
      : "### Closed via Mission Control\n\nMarked complete by owner; moving to next item.";
    await closeIssue(repoConfig.owner, repoConfig.name, issueNumber, closeMsg);

    const state = getSharedStateStore();
    // Closing the issue finishes its work: close the factory PR too (branch kept) and end the pipeline.
    const openPr = state.getItem(repoFull, issueNumber)?.prNumber;
    if (openPr) {
      await closePullRequest(repoConfig.owner, repoConfig.name, openPr, `Closing: issue #${issueNumber} was closed in Mission Control. The branch is kept.`).catch(() => {});
    }
    finishIssuePipeline(repoFull, issueNumber);
    state.upsertItem(repoFull, issueNumber, {
      stage: "completed",
      reason: body.comment?.trim() || "Closed by owner via Mission Control",
    });

    logger.info("owner_issue_closed", { repo: repoFull, issue: issueNumber, runNext: Boolean(body.runNext) });

    let runStarted = false;
    const maxSlots = config.runtime.concurrency || 2;
    if (body.runNext && busySlots() < maxSlots) {
      const runEntry: ActiveRun = {
        id: `run-${Date.now().toString(36)}`,
        kind: "pass",
        repo: repoFull,
        epic: focus.epic,
        driver: "auto",
        startedAt: new Date().toISOString(),
      };
      activeRuns.push(runEntry);
      runStarted = true;
      void (async () => {
        try {
          await runFactoryPassWatched({
            config,
            repoConfig,
            epicNumber: runEntry.epic,
            requireQueuedLabel: false,
            maxSubtasks: 1,
            concurrency: 1,
            state: getSharedStateStore(),
            logger,
          });
        } catch (err) {
          logger.error("close_next_pass_failed", { error: err instanceof Error ? err.message : String(err) });
        } finally {
          const idx = activeRuns.findIndex((r) => r.id === runEntry.id);
          if (idx >= 0) activeRuns.splice(idx, 1);
        }
      })();
    }

    return c.json({ ok: true, repo: repoFull, issue: issueNumber, runStarted });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error("owner_issue_close_failed", { issue: issueNumber, error: msg });
    return c.json({ error: msg }, 500);
  }
});

app.post("/api/issues/:number/approve", async (c) => {
  const issueNumber = Number.parseInt(c.req.param("number"), 10);
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
    return c.json({ error: "Invalid issue number" }, 400);
  }
  const body = (await c.req.json().catch(() => ({}))) as {
    repo?: string;
    comment?: string;
    triggerRun?: boolean;
  };
  try {
    const result = await submitOwnerApproval({
      repoKey: body.repo || process.env.FACTORY_REPO || "VerifyX",
      issueNumber,
      comment: body.comment || "",
      triggerRun: Boolean(body.triggerRun),
    });
    pushShellMessage({
      ts: new Date().toISOString(),
      role: "system",
      text: `Approved #${issueNumber} on ${result.repo} (removed needs-owner-approval / factory:blocked${result.runStarted ? ", started factory pass" : ""}).`,
    });
    return c.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error("owner_approval_failed", { issue: issueNumber, error: msg });
    return c.json({ error: msg }, 500);
  }
});

app.get("/api/agent/chat", (c) => c.json({ messages: shellHistory }));

app.post("/api/agent/chat", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    message?: string;
    repo?: string;
    driver?: string;
    targetIssue?: number | null;
  };
  const message = String(body.message || "").trim();
  if (!message) return c.json({ error: "Message is required" }, 400);

  const repoKey = body.repo || process.env.FACTORY_REPO || "VerifyX";
  const selectedDriver = String(body.driver || "auto").trim().toLowerCase();
  const explicitTargetIssue = Number.isInteger(Number(body.targetIssue)) && Number(body.targetIssue) > 0
    ? Number(body.targetIssue)
    : null;
  pushShellMessage({
    ts: new Date().toISOString(),
    role: "user",
    text: explicitTargetIssue ? `[→ #${explicitTargetIssue}] ${message}` : message,
  });

  // Built-in slash / natural commands for setting Epic or Issue focus right in chat
  const focusEpicMatch = message.match(/^(?:\/focus\s+epic|focus\s+on\s+epic|work\s+on\s+epic)\s+#?(\d+)\b/i);
  if (focusEpicMatch) {
    const epicNumber = Number.parseInt(focusEpicMatch[1], 10);
    const focus = setFocusTarget({ repo: repoKey, epic: epicNumber, focusIssues: [] });
    const reply = `Focus switched to **${focus.repo} Epic #${epicNumber}**. Scheduled cron ticks and "Run Next Subtask" will now work on Epic #${epicNumber}.`;
    pushShellMessage({ ts: new Date().toISOString(), role: "system", text: reply });
    return c.json({ ok: true, focus, reply, messages: shellHistory });
  }

  const focusIssueMatch = message.match(/^(?:\/focus\s+issues?|focus\s+on\s+issues?|work\s+on\s+issues?)\s+([#\d,\s]+)/i);
  if (focusIssueMatch) {
    const nums = [...focusIssueMatch[1].matchAll(/\d+/g)]
      .map((m) => Number.parseInt(m[0], 10))
      .filter((n) => Number.isInteger(n) && n > 0);
    if (nums.length > 0) {
      const config = loadConfig();
      const repoConfig = getRepoConfig(config, repoKey);
      for (const n of nums) {
        try {
          await editIssueLabels(repoConfig.owner, repoConfig.name, n, {
            add: [config.labels.queued],
            remove: [config.labels.blocked],
          });
        } catch {
          // Best-effort label sync
        }
      }
      const focus = setFocusTarget({ repo: repoKey, focusIssues: nums });
      const reply = `Pinned focus to issue(s) **#${nums.join(", #")}** on ${focus.repo} (added \`factory:queued\`).`;
      pushShellMessage({ ts: new Date().toISOString(), role: "system", text: reply });
      return c.json({ ok: true, focus, reply, messages: shellHistory });
    }
  }

  // Built-in slash command: /approve <issueNumber> [decision notes]
  const approveMatch = message.match(/^\/approve\s+#?(\d+)(?:\s+([\s\S]+))?$/i);
  if (approveMatch) {
    const issueNumber = Number.parseInt(approveMatch[1], 10);
    const notes = (approveMatch[2] || "").trim();
    try {
      const res = await submitOwnerApproval({
        repoKey,
        issueNumber,
        comment: notes,
        triggerRun: false,
      });
      const reply = `Approved #${issueNumber} on ${res.repo}. Posted your decision comment and removed \`needs-owner-approval\` / \`factory:blocked\`. It is now queued for the next pass.`;
      pushShellMessage({ ts: new Date().toISOString(), role: "system", text: reply });
      return c.json({ ok: true, reply, messages: shellHistory });
    } catch (err) {
      const errText = `Approval failed for #${issueNumber}: ${err instanceof Error ? err.message : String(err)}`;
      pushShellMessage({ ts: new Date().toISOString(), role: "system", text: errText });
      return c.json({ error: errText, messages: shellHistory }, 500);
    }
  }

  // Subscription-backed read-only agent shell (Claude / Antigravity / Cursor — $0 metered API)
  try {
    const config = loadConfig();
    const repoConfig = getRepoConfig(config, repoKey);
    const state = getSharedStateStore();

    const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
    const liveSnap = getLiveAgentsSnapshot();
    const issueMention = message.match(/#(\d+)/);
    const resolvedTargetNum = explicitTargetIssue ?? (issueMention ? Number.parseInt(issueMention[1], 10) : null);
    const activePipeline = resolvedTargetNum
      ? liveSnap.pipelines.find((p) => p.issueNumber === resolvedTargetNum) || null
      : null;
    const activeWorker = resolvedTargetNum
      ? liveSnap.workers.find((w) => w.issueNumber === resolvedTargetNum) || null
      : null;
    const mentionedItem = resolvedTargetNum ? state.getItem(repoFull, resolvedTargetNum) : null;
    const latestRepoItem = state
      .listItems()
      .filter((it) => it.repo === repoFull && it.lastDriver)
      .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))[0];
    const targetItem = mentionedItem || latestRepoItem;

    const codingPrimary =
      activeWorker?.driver ||
      activePipeline?.activeDriver ||
      targetItem?.lastDriver ||
      config.runtime.implementerDriver;
    const codingModel =
      activeWorker?.model ||
      activePipeline?.activeModel ||
      targetItem?.lastModel ||
      null;
    const codingFailover = [config.runtime.implementerDriver, config.runtime.implementerFailover]
      .filter(Boolean)
      .join(",");
    const targetTier = targetItem ? selectModelTier(targetItem.labels || []) : "standard";

    const modelsOverride: Record<string, Record<string, string>> = { ...config.runtime.models };
    if (selectedDriver === "auto" && codingPrimary && codingModel && codingModel !== "default") {
      modelsOverride[codingPrimary] = {
        ...(modelsOverride[codingPrimary] || {}),
        [targetTier]: codingModel,
      };
    }

    const chatConfig = {
      ...config,
      runtime: {
        ...config.runtime,
        models: modelsOverride,
        ...(selectedDriver !== "auto"
          ? { verifierDriver: selectedDriver, verifierFailover: codingFailover }
          : {
              verifierDriver: codingPrimary,
              verifierFailover: codingFailover,
            }),
      },
    };

    const basePath = await ensureBaseRepo(config.runtime.reposDir, repoConfig);
    const targetWorktreePath =
      mentionedItem?.worktreePath && fs.existsSync(mentionedItem.worktreePath)
        ? mentionedItem.worktreePath
        : basePath;
    const trackedSummary = state
      .listItems()
      .slice(-8)
      .map(
        (it) =>
          `- #${it.issueNumber} (${it.stage}${it.lastDriver ? `, coded by ${it.lastDriver}/${it.lastModel || "default"}` : ""}): ${it.title}${it.prUrl ? ` [PR ${it.prUrl}]` : ""}`
      )
      .join("\n");

    const activeTargetContext = activePipeline || activeWorker
      ? [
          "",
          `## Targeted Active Agent (Issue #${resolvedTargetNum})`,
          `- **Phase:** ${activePipeline?.phase || activeWorker?.role || "running"}`,
          `- **Current Step:** ${activePipeline?.currentStep || activeWorker?.currentAction || "working"}`,
          `- **Driver / Model:** ${codingPrimary}/${codingModel || "default"}`,
          `- **Workspace Mounted:** ${targetWorktreePath === basePath ? "base repo (read-only)" : `live issue worktree ${targetWorktreePath} (read-only)`}`,
          ...(activeWorker?.activity?.length
            ? [
                "- **Recent Activity:**",
                ...activeWorker.activity
                  .slice(-6)
                  .map((a) => `  - [${a.kind}] ${a.text}${a.detail ? ` (${a.detail})` : ""}`),
              ]
            : []),
        ].join("\n")
      : "";

    const prompt = [
      `You are the VerifyX Factory Agent Shell assistant for repository ${repoFull} (codebase is read-only; GitHub CLI \`gh\` is authenticated for reading, creating, updating, closing, and deleting issues/labels/sub-issues when requested by the owner).`,
      "Answer the owner's question concisely and accurately using the repository, `gh` CLI, and factory state below.",
      "Do not attempt to edit repository files; if the owner wants to approve an issue, remind them they can run `/approve <issue#> <decision>`.",
      activeTargetContext,
      "",
      "Tracked factory items:",
      trackedSummary || "(none yet)",
      "",
      `Owner message: ${message}`,
    ].join("\n");

    logger.info("agent_shell_prompt", {
      repo: repoKey,
      targetIssue: resolvedTargetNum,
      driver: selectedDriver === "auto" ? codingPrimary : selectedDriver,
      tier: targetTier,
    });
    const res = await invokeAgent({
      config: chatConfig,
      state,
      logger,
      role: "verifier",
      tier: targetTier,
      prompt,
      worktreePath: targetWorktreePath,
      baseRepoPath: basePath,
      readOnly: true,
      allowGithubCli: true,
    });

    const replyText = res.ok
      ? (res.stdout || "").trim() || "(no output)"
      : `Agent call failed (${res.driver || selectedDriver}, exit ${res.code}): ${(res.stderr || res.stdout || "unknown error").slice(0, 600)}`;

    pushShellMessage({
      ts: new Date().toISOString(),
      role: "assistant",
      text: replyText,
      driver: res.model ? `${res.driver}/${res.model}` : (res.driver || selectedDriver),
    });

    return c.json({ ok: res.ok, driver: res.driver, reply: replyText, messages: shellHistory });
  } catch (err) {
    const errText = err instanceof Error ? err.message : String(err);
    pushShellMessage({ ts: new Date().toISOString(), role: "system", text: `Error: ${errText}` });
    return c.json({ error: errText, messages: shellHistory }, 500);
  }
});

app.get("/api/plan", async (c) => {
  try {
    const config = loadConfig();
    const repoKey = c.req.query("repo") || process.env.FACTORY_REPO || "VerifyX";
    const epicParam = c.req.query("epic");
    const epicNumber = epicParam ? Number.parseInt(epicParam, 10) : null;
    const repoConfig = getRepoConfig(config, repoKey);

    const { epic, plan } = await loadBacklogPlan({
      config,
      repoConfig,
      epicNumber: Number.isInteger(epicNumber) ? epicNumber : null,
      requireQueuedLabel: c.req.query("queuedOnly") === "true",
    });

    return c.json({
      repo: `${repoConfig.owner}/${repoConfig.name}`,
      concurrency: config.runtime.concurrency || 2,
      epic: epic
        ? { number: epic.number, title: epic.title, progress: epic.subIssuesSummary }
        : null,
      eligible: plan.eligible.map((item) => ({
        number: item.issue.number,
        title: item.issue.title,
        tier: selectModelTier(item.issue.labels),
        labels: item.issue.labels,
        unblocks: item.unblocks ?? 0,
      })),
      skipped: plan.skipped
        .filter((s) => s.reason !== "already_closed")
        .map((s) => ({
          number: s.issue.number,
          title: s.issue.title,
          reason: s.reason,
          openDeps: s.openDeps ?? [],
          conflictingAreas: s.conflictingAreas ?? [],
        })),
      completed: plan.skipped
        .filter((s) => s.reason === "already_closed")
        .map((s) => ({
          number: s.issue.number,
          title: s.issue.title,
          url: s.issue.url || `https://github.com/${repoConfig.owner}/${repoConfig.name}/issues/${s.issue.number}`,
          labels: s.issue.labels ?? [],
        })),
      closedCount: plan.skipped.filter((s) => s.reason === "already_closed").length,
    });
  } catch (err) {
    logger.error("api_plan_failed", { error: err instanceof Error ? err.message : String(err) });
    return c.json({ error: "Failed to load Epic backlog plan" }, 500);
  }
});

app.get("/api/security/audit", (c) => {
  const config = loadConfig();
  const audit = new SecurityAuditLog(config.runtime.stateFile);
  return c.json(audit.getSummary(40));
});

type SecurityReviewRunRecord = {
  id: string;
  ts: string;
  repo: string;
  prNumber: number | null;
  scope: string;
  customInstructions: string;
  methodology: string;
  drivers: string[];
  status: "running" | "completed" | "failed";
  phase: "recon" | "hunting" | "validating" | "reporting" | "done" | "error";
  step: string;
  result: Record<string, unknown> | null;
  error: string | null;
};

// Manual security review runs are kept on the state volume so results survive refreshes and restarts.
const securityReviewsPath = () => path.join(path.dirname(loadConfig().runtime.stateFile), "security-reviews.json");
function loadSecurityReviewRuns(): SecurityReviewRunRecord[] {
  try {
    const runs = JSON.parse(fs.readFileSync(securityReviewsPath(), "utf8")) as SecurityReviewRunRecord[];
    // A run that was in progress when the server stopped can never finish: say so instead of spinning forever.
    return runs.map((r) =>
      r.status === "running" ? { ...r, status: "failed", phase: "error", error: "Interrupted by a restart", step: "Interrupted by a restart" } : r
    );
  } catch {
    return [];
  }
}
function saveSecurityReviewRuns() {
  try {
    writeJsonAtomic(securityReviewsPath(), securityReviewRuns.slice(-25));
  } catch (err) {
    logger.warn("security_reviews_save_failed", { error: err instanceof Error ? err.message : String(err) });
  }
}
const securityReviewRuns: SecurityReviewRunRecord[] = loadSecurityReviewRuns();
const KNOWN_REVIEW_DRIVERS = new Set(["claude", "cursor", "antigravity", "devin"]);

app.get("/api/security/reviews", (c) => {
  return c.json({ ok: true, runs: securityReviewRuns.slice(-20) });
});

app.post("/api/security/review", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    repo?: string;
    prNumber?: number | string | null;
    scope?: string;
    customInstructions?: string;
    methodology?: string;
    driver?: string;
    drivers?: string[];
    async?: boolean;
  };
  try {
    const config = loadConfig();
    const repoKey = body.repo || getFocusTarget().repo || "VerifyX";
    const repoConfig = getRepoConfig(config, repoKey);
    const parsedPr =
      body.prNumber !== undefined && body.prNumber !== null && String(body.prNumber).trim() !== ""
        ? Number.parseInt(String(body.prNumber).replace(/^#/, ""), 10)
        : null;
    const validPr = parsedPr !== null && Number.isInteger(parsedPr) && parsedPr > 0 ? parsedPr : null;
    const scope = String(body.scope || "").trim();
    const customInstructions = String(body.customInstructions || "").trim();
    const methodology = String(body.methodology || "hunter-verifier").trim();
    const requested = Array.isArray(body.drivers) ? body.drivers.map((d) => String(d).trim().toLowerCase()).filter((d) => KNOWN_REVIEW_DRIVERS.has(d)) : [];
    const driversList = requested.length > 0 ? [...new Set(requested)] : ["antigravity", "cursor"];
    if (securityReviewRuns.some((r) => r.status === "running")) {
      return c.json({ error: "A security review is already running. Wait for it to finish.", runs: securityReviewRuns.slice(-20) }, 409);
    }

    if (body.async) {
      const run: SecurityReviewRunRecord = {
        id: `sec-${Date.now().toString(36)}`,
        ts: new Date().toISOString(),
        repo: `${repoConfig.owner}/${repoConfig.name}`,
        prNumber: validPr,
        scope,
        customInstructions,
        methodology,
        drivers: driversList,
        status: "running",
        phase: "recon",
        step: "Starting Cloudflare 6-phase security audit pipeline…",
        result: null,
        error: null,
      };
      securityReviewRuns.push(run);
      if (securityReviewRuns.length > 25) securityReviewRuns.splice(0, securityReviewRuns.length - 25);
      saveSecurityReviewRuns();

      void (async () => {
        try {
          const result = await runManualSecurityReview({
            config,
            repoConfig,
            prNumber: validPr,
            scope,
            customInstructions,
            methodology,
            driver: body.driver || "auto",
            drivers: driversList,
            onProgress: ({ phase, step }: { phase?: string; step?: string }) => {
              if (phase) run.phase = phase as SecurityReviewRunRecord["phase"];
              if (step) run.step = step;
              saveSecurityReviewRuns();
            },
            state: getSharedStateStore(),
            logger,
          });
          run.status = "completed";
          run.phase = "done";
          run.step = result.passed ? "Verified PASS" : "Findings detected (FAIL)";
          run.result = result as unknown as Record<string, unknown>;
        } catch (err) {
          run.status = "failed";
          run.phase = "error";
          run.error = err instanceof Error ? err.message : String(err);
          run.step = run.error;
          logger.error("manual_security_review_failed", { error: run.error });
        } finally {
          saveSecurityReviewRuns();
        }
      })();

      return c.json({ ok: true, accepted: true, run, runs: securityReviewRuns.slice(-20) }, 202);
    }

    const result = await runManualSecurityReview({
      config,
      repoConfig,
      prNumber: validPr,
      scope,
      customInstructions,
      methodology,
      driver: body.driver || "auto",
      drivers: Array.isArray(body.drivers) ? body.drivers : null,
      state: getSharedStateStore(),
      logger,
    });
    return c.json({ ok: true, ...result });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error("manual_security_review_failed", { error: msg });
    return c.json({ error: msg }, 500);
  }
});

app.get("/api/drivers/oauth", (c) => {
  return c.json({ ok: true, sessions: getAllDriverOAuthStatuses() });
});

app.post("/api/drivers/:driver/oauth/start", async (c) => {
  const driver = String(c.req.param("driver") || "").trim().toLowerCase();
  try {
    const config = loadConfig();
    const session = await startDriverOAuthLogin({
      config,
      driver,
      state: getSharedStateStore(),
      logger,
    });
    return c.json({ ok: true, session });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return c.json({ error: msg }, 400);
  }
});

app.post("/api/drivers/:driver/oauth/code", async (c) => {
  const driver = String(c.req.param("driver") || "").trim().toLowerCase();
  const body = (await c.req.json().catch(() => ({}))) as { code?: string };
  try {
    const session = submitDriverOAuthCode({
      driver,
      code: body.code || "",
      logger,
    });
    return c.json({ ok: true, session });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return c.json({ error: msg }, 400);
  }
});

app.post("/api/drivers/:driver/oauth/cancel", (c) => {
  const driver = String(c.req.param("driver") || "").trim().toLowerCase();
  return c.json(cancelDriverOAuthLogin(driver));
});

// Waste in agent runs (loops, full test suites, generated files, huge outputs, error storms) with a fix for each.
app.get("/api/metrics/waste", (c) => c.json(wasteReport({ days: Number(c.req.query("days")) || 7 })));

// Update canary: runs started since a factory update and how many failed through the factory's own fault. Self-update
// rolls back when the new version blocks work it should have done (FACTORY_UPDATE_CANARY_MAX factory blocks).
app.get("/api/metrics/update-canary", (c) => {
  const raw = String(c.req.query("since") || "");
  const sinceMs = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) || Date.now() - 3_600_000;
  const config = loadConfig();
  const rc = getRepoConfig(config, getFocusTarget().repo);
  const attempts = listAttempts(getSharedStateStore(), { repo: `${rc.owner}/${rc.name}`, limit: 300 }).filter((a: Record<string, any>) => Date.parse(a.updatedAt || a.startedAt) >= sinceMs);
  const factoryBlocks = attempts.filter((a: Record<string, any>) => a.outcome === "blocked" && a.blockClass === "factory").length;
  const limit = Number(process.env.FACTORY_UPDATE_CANARY_MAX) || 2;
  return c.json({
    since: new Date(sinceMs).toISOString(),
    runs: attempts.length,
    factoryBlocks,
    codeBlocks: attempts.filter((a: Record<string, any>) => a.outcome === "blocked" && a.blockClass === "code").length,
    shipped: attempts.filter((a: Record<string, any>) => ["merged", "deployed"].includes(a.outcome)).length,
    healthy: factoryBlocks < limit,
  });
});

// Per-stage scorecard: what each stage costs per shipped issue and how good its output is.
app.get("/api/metrics/scorecard", (c) => {
  const config = loadConfig();
  const rc = getRepoConfig(config, getFocusTarget().repo);
  const state = getSharedStateStore();
  return c.json(
    computeScorecard({
      attempts: listAttempts(state, { repo: `${rc.owner}/${rc.name}`, limit: 500 }),
      items: state.listItems().filter((it: Record<string, any>) => it.repo === `${rc.owner}/${rc.name}`),
      findingStats: readFindingStats(config.runtime.stateFile),
    })
  );
});
// Where time goes and which failures are the factory's own: hours per stage (including waiting for a slot), started
// issues standing idle, the same failure on several issues, and how many CLIs are usable.
app.get("/api/metrics/bottlenecks", (c) => {
  const config = loadConfig();
  const rc = getRepoConfig(config, getFocusTarget().repo);
  const state = getSharedStateStore();
  const repoFull = `${rc.owner}/${rc.name}`;
  return c.json(
    bottleneckReport({
      items: state.listItems().filter((it: Record<string, any>) => it.repo === repoFull),
      eventsFor: (it: Record<string, any>) => state.listEvents(repoFull, it.issueNumber, 300),
      running: new Set((getLiveAgentsSnapshot().pipelines || []).filter((p: Record<string, any>) => p.repo === repoFull).map((p: Record<string, any>) => Number(p.issueNumber))),
      drivers: state.data.driverHealth || {},
      slots: config.runtime.concurrency || 2,
      attempts: listAttempts(state, { repo: repoFull, limit: 500 }),
      days: Number(c.req.query("days")) || 7,
    })
  );
});
// Watch recorder: one snapshot of the factory every five minutes, kept on the state volume, so a stretch of
// unattended running can be analysed afterwards (GET /api/watch/report?hours=5). FACTORY_WATCH=false turns it off.
let lastWatchAt = new Date().toISOString();
async function recordWatchSnapshot() {
  if (process.env.FACTORY_WATCH === "false") return null;
  const config = loadConfig();
  const rc = getRepoConfig(config, getFocusTarget().repo);
  const repoFull = `${rc.owner}/${rc.name}`;
  const state = getSharedStateStore();
  const stats = config.runtime.executionMode === "docker" ? await runCmd("docker", ["stats", "--no-stream", "--format", "{{json .}}"], { timeoutMs: 20_000 }).catch(() => null) : null;
  const since = lastWatchAt;
  lastWatchAt = new Date().toISOString();
  const snapshot = buildSnapshot({
    bootId: LEASE_HOLDER,
    items: state.listItems().filter((it: Record<string, any>) => it.repo === repoFull),
    pipelines: (getLiveAgentsSnapshot().pipelines || []).filter((p: Record<string, any>) => p.repo === repoFull),
    slots: config.runtime.concurrency || 2,
    drivers: state.data.driverHealth || {},
    research: researchBudgetStatus(config.runtime.stateFile),
    logs: readLogs({ level: "warn", since, days: 1, limit: 3000 }),
    containers: parseDockerStats(String(stats?.stdout || "")),
    attempts: listAttempts(state, { repo: repoFull, limit: 500 }),
  });
  appendSnapshot(config.runtime.stateFile, snapshot);
  pruneSnapshots(config.runtime.stateFile);
  return snapshot;
}
new Cron(process.env.FACTORY_WATCH_SCHEDULE || "*/5 * * * *", { protect: true }, () => {
  void recordWatchSnapshot().catch((err) => logger.warn("watch_snapshot_failed", { error: err instanceof Error ? err.message : String(err) }));
});
setTimeout(() => void recordWatchSnapshot().catch(() => {}), 45_000).unref();
app.get("/api/watch", (c) => {
  const snapshots = readSnapshots(loadConfig().runtime.stateFile, { hours: Number(c.req.query("hours")) || 5 });
  return c.json({ count: snapshots.length, first: snapshots[0]?.at ?? null, latest: snapshots.at(-1) ?? null });
});
app.get("/api/watch/report", (c) => c.json(analyzeWatch(readSnapshots(loadConfig().runtime.stateFile, { hours: Number(c.req.query("hours")) || 5 }))));
app.post("/api/watch/snapshot", async (c) => c.json({ snapshot: await recordWatchSnapshot() }));

app.get("/api/metrics/lead-time", (c) =>
  c.json({ stages: computeLeadTimeStats(getSharedStateStore().listItems()) })
);

app.get("/api/evals/transcripts", (c) =>
  c.json({
    transcripts: listTranscripts(transcriptsDir(getSharedStateStore()), {
      repo: c.req.query("repo") || null,
      issueNumber: Number(c.req.query("issue")) || null,
    }).slice(0, 200),
  })
);

app.get("/api/evals/transcripts/:name", (c) => {
  const text = readTranscript(transcriptsDir(getSharedStateStore()), c.req.param("name"));
  return text === null ? c.json({ error: "not_found" }, 404) : c.text(text);
});

app.get("/api/evals", (c) => {
  const config = loadConfig();
  const repoKey = c.req.query("repo") || getFocusTarget().repo || "VerifyX";
  const repoConfig = getRepoConfig(config, repoKey);
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const store = new LessonsAndEvalsStore(
    path.join(path.dirname(config.runtime.stateFile), "lessons.json")
  );
  const evalState = getSharedStateStore();
  return c.json({
    repo: repoFull,
    // One record per attempt, outcomes tracked through merge, revert and follow-up fixes.
    evals: summarizeAttempts(listAttempts(evalState, { repo: repoFull })),
    regression: regressionReport(evalState, repoFull),
    plans: planQuality(evalState, repoFull),
    lessons: store.listLessons(repoFull),
    graduationCandidates: store.getGraduationCandidates(repoFull),
    bands: loadControlBands(),
  });
});

app.post("/api/evals/consolidate", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { repo?: string };
  const config = loadConfig();
  const repoKey = body.repo || getFocusTarget().repo || "VerifyX";
  const repoConfig = getRepoConfig(config, repoKey);
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const store = new LessonsAndEvalsStore(
    path.join(path.dirname(config.runtime.stateFile), "lessons.json")
  );
  const report = store.consolidateLessons(repoFull);
  logger.info("lessons_consolidated", { repo: repoFull, ...report });
  return c.json({
    ok: true,
    repo: repoFull,
    ...report,
    evals: store.getEvalSummary(),
    lessons: store.listLessons(repoFull),
  });
});

type PlannerSession = {
  repo: string;
  id?: string;
  title?: string;
  // Set when the conversation was started from "Needs you" to decide what to do with an issue.
  linkedIssue?: { number: number; prNumber?: number | null; title?: string; redesign?: boolean } | null;
  createdAt?: string;
  updatedAt?: string;
  claudeSessionId?: string | null;
  pendingTurn?: boolean;
  history?: Array<{ at: string; epicTitle: string; epicNumber?: number | null; subtasks: number }>;
  messages: Array<{ ts: string; role: "user" | "assistant"; text: string; driver?: string; model?: string }>;
  draftPlan: {
    driver?: string;
    model?: string;
    planId?: string;
    lint?: unknown;
    review?: unknown;
    intent_md: string;
    spec_md: string;
    epic: { title: string; body?: string; labels?: string[] };
    subtasks: Array<{ id?: string; title: string; labels?: string[]; depends_on?: string[]; body?: string }>;
  } | null;
  published: {
    epic?: { number: number | null; url: string } | null;
    subtasks?: Array<{ id?: string | null; number: number | null; title: string; url: string }>;
  } | null;
};

function getPlannerSessionFilePath() {
  const config = loadConfig();
  return path.join(path.dirname(config.runtime.stateFile), "planner-session.json");
}

function loadPlannerSessionFromDisk(): PlannerSession {
  try {
    const filePath = getPlannerSessionFilePath();
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<PlannerSession>;
      return {
        ...parsed,
        repo: parsed.repo || process.env.FACTORY_REPO || "VerifyX",
        messages: Array.isArray(parsed.messages) ? parsed.messages : [],
        draftPlan: parsed.draftPlan ?? null,
        published: parsed.published ?? null,
      };
    }
  } catch {
    // Fall back to empty session if corrupted/missing
  }
  return {
    repo: process.env.FACTORY_REPO || "VerifyX",
    messages: [],
    draftPlan: null,
    published: null,
  };
}

/** Give a conversation an id, a title from its first message, and an updated time. */
function ensureThreadMeta(session: PlannerSession) {
  session.id ||= crypto.randomUUID().slice(0, 8);
  session.createdAt ||= new Date().toISOString();
  session.updatedAt = new Date().toISOString();
  if (!session.title) {
    const first = session.messages.find((m) => m.role === "user")?.text.replace(/\s+/g, " ").trim();
    if (first) session.title = first.length > 60 ? `${first.slice(0, 57)}…` : first;
  }
}

function savePlannerSessionToDisk(session: PlannerSession) {
  ensureThreadMeta(session);
  try {
    const filePath = getPlannerSessionFilePath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(session, null, 2) + "\n", "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    logger.warn("planner_session_save_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

let plannerSession: PlannerSession = loadPlannerSessionFromDisk();

const plannerThreadsPath = () => path.join(path.dirname(loadConfig().runtime.stateFile), "planner-threads.json");
function loadPlannerThreads(): Record<string, PlannerSession> {
  let threads: Record<string, PlannerSession> = {};
  try {
    threads = JSON.parse(fs.readFileSync(plannerThreadsPath(), "utf8"));
  } catch {
    threads = {};
  }
  // One-time import of the older one-thread-per-repo archive.
  const legacy = path.join(path.dirname(loadConfig().runtime.stateFile), "planner-sessions-archive.json");
  try {
    for (const session of Object.values(JSON.parse(fs.readFileSync(legacy, "utf8")) as Record<string, PlannerSession>)) {
      ensureThreadMeta(session);
      threads[session.id as string] = session;
    }
    fs.renameSync(legacy, `${legacy}.migrated`);
    savePlannerThreads(threads);
  } catch {
    // No legacy archive
  }
  return threads;
}
function savePlannerThreads(threads: Record<string, PlannerSession>) {
  try {
    fs.mkdirSync(path.dirname(plannerThreadsPath()), { recursive: true });
    const tmp = `${plannerThreadsPath()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(threads, null, 2));
    fs.renameSync(tmp, plannerThreadsPath());
  } catch (err) {
    logger.warn("planner_threads_save_failed", { error: err instanceof Error ? err.message : String(err) });
  }
}
const emptyPlannerSession = (repo: string): PlannerSession => ({ repo, messages: [], draftPlan: null, published: null });

/** Park the active conversation (if it has anything in it) and make `next` active. */
function activatePlannerThread(next: PlannerSession) {
  const threads = loadPlannerThreads();
  if (plannerSession.messages.length > 0 || plannerSession.draftPlan) {
    ensureThreadMeta(plannerSession);
    threads[plannerSession.id as string] = plannerSession;
  }
  if (next.id) delete threads[next.id];
  savePlannerThreads(threads);
  plannerSession = next;
  savePlannerSessionToDisk(plannerSession);
}

function listPlannerThreads(repo: string) {
  const all = [plannerSession, ...Object.values(loadPlannerThreads())].filter((t) => t.repo === repo);
  return all
    .map((t) => ({
      id: t.id || "",
      title: t.title || "New conversation",
      updatedAt: t.updatedAt || t.createdAt || "",
      messages: t.messages.length,
      hasDraft: Boolean(t.draftPlan),
      published: Boolean(t.published?.epic?.number),
      active: t === plannerSession,
    }))
    .sort((a, b) => Number(b.active) - Number(a.active) || b.updatedAt.localeCompare(a.updatedAt));
}

/** Switching repos opens that repo's most recent conversation (or a new one) instead of wiping. */
function switchPlannerRepo(repoKey: string) {
  if (plannerSession.repo === repoKey) return;
  const latest = Object.values(loadPlannerThreads())
    .filter((t) => t.repo === repoKey)
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))[0];
  activatePlannerThread(latest || emptyPlannerSession(repoKey));
}

// A research turn cut off by a restart is re-run once on boot instead of leaving the owner's
// message unanswered.
setTimeout(() => {
  const last = plannerSession.messages.at(-1);
  if (!plannerSession.pendingTurn || last?.role !== "user" || plannerTurnInFlight) return;
  plannerSession.messages.pop();
  plannerSession.pendingTurn = false;
  logger.info("planner_turn_resumed_after_restart", { repo: plannerSession.repo });
  void app.request("/api/planner/chat", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(process.env.FACTORY_API_TOKEN ? { authorization: `Bearer ${process.env.FACTORY_API_TOKEN}` } : {}),
    },
    body: JSON.stringify({ repo: plannerSession.repo, message: last.text }),
  });
}, 5000).unref();
{
  const repaired = confirmUnansweredInstructions(plannerSession.messages);
  if (repaired.changed) {
    plannerSession = { ...plannerSession, messages: repaired.messages };
    savePlannerSessionToDisk(plannerSession);
  }
}

function getPlannerFrontierInfo(driverOverride?: string) {
  const config = loadConfig();
  const state = getSharedStateStore();
  const resolved = buildPlannerRuntimeConfig(config, driverOverride || "auto");
  const primaryCooling = state.isDriverCoolingDown(resolved.plannerDriver);
  if (primaryCooling && !state.isDriverCoolingDown(resolved.fallbackDriver)) {
    return {
      driver: resolved.fallbackDriver,
      model: resolved.fallbackModel,
      fallbackActive: true,
      fallbackDriver: resolved.fallbackDriver,
      fallbackModel: resolved.fallbackModel,
    };
  }
  return {
    driver: resolved.plannerDriver,
    model: resolved.plannerModel,
    fallbackActive: false,
    fallbackDriver: resolved.fallbackDriver,
    fallbackModel: resolved.fallbackModel,
  };
}

let plannerTurnInFlight = false;
let plannerTurnError: string | null = null;
let plannerAbortController: AbortController | null = null;

app.get("/api/planner/chat", (c) => {
  const driverOverride = c.req.query("driver") || undefined;
  const liveSnapshot = getLiveAgentsSnapshot();
  // Only the planner's own runs (tagged purpose "planner"); security reviews and automatic issue
  // clarification are also read-only verifier runs and must not show as a planner turn.
  const activePlanner = liveSnapshot.workers.find((w) => (w as { purpose?: string | null }).purpose === "planner");
  return c.json({
    ...plannerSession,
    running: plannerTurnInFlight || Boolean(activePlanner),
    threads: listPlannerThreads(plannerSession.repo),
    lastError: plannerTurnError,
    frontier: getPlannerFrontierInfo(driverOverride),
    liveStream: activePlanner
      ? {
          id: activePlanner.id,
          driver: activePlanner.driver,
          model: activePlanner.model,
          currentAction: activePlanner.currentAction,
          startedAt: activePlanner.startedAt,
          activity: (activePlanner.activity || []).slice(-20),
          // The reply as it is being written (full text, not just the last few activity entries).
          partialText: String((activePlanner as { partialText?: string }).partialText || "").slice(-20000),
        }
      : null,
  });
});

app.delete("/api/planner/chat", (c) => {
  if (plannerAbortController) {
    plannerAbortController.abort();
    plannerAbortController = null;
  }
  plannerTurnInFlight = false;
  const repoKey = c.req.query("repo") || getFocusTarget().repo || "VerifyX";
  const history = [...(plannerSession.history || [])];
  if (plannerSession.draftPlan) {
    history.unshift({
      at: new Date().toISOString(),
      epicTitle: plannerSession.draftPlan.epic.title,
      epicNumber: plannerSession.published?.epic?.number ?? null,
      subtasks: plannerSession.draftPlan.subtasks.length,
    });
  }
  activatePlannerThread({ ...emptyPlannerSession(repoKey), history: history.slice(0, 20) });
  plannerTurnError = null;
  savePlannerSessionToDisk(plannerSession);
  return c.json({ ok: true, ...plannerSession });
});

app.post("/api/planner/chat/stop", (c) => {
  const wasRunning = plannerTurnInFlight;
  if (plannerAbortController) {
    plannerAbortController.abort();
    plannerAbortController = null;
  }
  plannerTurnInFlight = false;
  plannerSession.pendingTurn = false;
  if (wasRunning) {
    plannerSession.messages.push({
      ts: new Date().toISOString(),
      role: "assistant",
      text: "_Stopped by owner._",
      driver: "system",
      model: "interrupted",
    });
    savePlannerSessionToDisk(plannerSession);
    logger.info("planner_chat_stopped_by_owner", { repo: plannerSession.repo });
  }
  return c.json({ ok: true, stopped: wasRunning, running: false, ...plannerSession });
});

app.post("/api/planner/chat", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    repo?: string;
    message?: string;
    driver?: string;
    mode?: string;
  };
  const message = String(body.message || "").trim();
  if (!message) {
    return c.json({ error: "Provide a research question or planning instruction." }, 400);
  }
  if (plannerTurnInFlight) {
    return c.json({ error: "A research turn is already running. Please wait for it to finish." }, 409);
  }
  try {
    const config = loadConfig();
    const repoKey = body.repo || getFocusTarget().repo || "VerifyX";
    const repoConfig = getRepoConfig(config, repoKey);
    switchPlannerRepo(repoKey);

    plannerSession.messages.push({
      ts: new Date().toISOString(),
      role: "user",
      text: message,
    });
    const repaired = confirmUnansweredInstructions(plannerSession.messages);
    if (repaired.changed) plannerSession.messages = repaired.messages;
    plannerSession.pendingTurn = true;
    savePlannerSessionToDisk(plannerSession);
    plannerTurnInFlight = true;
    plannerTurnError = null;
    const turnController = new AbortController();
    plannerAbortController = turnController;

    // Run in the background so long research turns never hit Cloudflare Tunnel's 100s HTTP timeout.
    void runPlannerChatTurn({
      config,
      repoConfig,
      messages: [...plannerSession.messages],
      draftPlan: plannerSession.draftPlan,
      driver: body.driver || "auto",
      mode: body.mode === "quick" ? "quick" : "deep",
      // Follow-up turns continue the same Claude session instead of re-reading the repo cold.
      resumeSessionId: plannerSession.claudeSessionId || null,
      state: getSharedStateStore(),
      logger: logger.child({ purpose: "planner" }),
      signal: turnController.signal,
    })
      .then((turn) => {
        plannerSession.pendingTurn = false;
        if (turnController.signal.aborted || turn.aborted) {
          savePlannerSessionToDisk(plannerSession);
          return;
        }
        if (turn.driver === "claude" && turn.sessionId) plannerSession.claudeSessionId = turn.sessionId;
        plannerSession.messages.push({
          ts: new Date().toISOString(),
          role: "assistant",
          text: turn.reply,
          driver: turn.driver,
          model: turn.model,
        });
        if (turn.planUpdated && turn.draftPlan) {
          plannerSession.draftPlan = turn.draftPlan;
          plannerSession.published = null;
        }
        savePlannerSessionToDisk(plannerSession);
      })
      .catch((err) => {
        plannerSession.pendingTurn = false;
        if (turnController.signal.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        plannerTurnError = msg;
        logger.error("planner_chat_failed", { error: msg });
        plannerSession.messages.push({
          ts: new Date().toISOString(),
          role: "assistant",
          text: `⚠️ Research planner failed: ${msg}`,
          driver: body.driver || "planner",
          model: "error",
        });
        savePlannerSessionToDisk(plannerSession);
      })
      .finally(() => {
        if (plannerAbortController === turnController) {
          plannerAbortController = null;
          plannerTurnInFlight = false;
        }
      });

    return c.json({ ok: true, accepted: true, running: true, ...plannerSession }, 202);
  } catch (err) {
    plannerTurnInFlight = false;
    const msg = err instanceof Error ? err.message : String(err);
    logger.error("planner_chat_failed", { error: msg });
    return c.json({ error: msg }, 500);
  }
});

// Conversations, like Claude Desktop: list, new, open, rename, delete. Switching is refused mid-turn.
app.get("/api/planner/threads", (c) => c.json({ threads: listPlannerThreads(c.req.query("repo") || plannerSession.repo) }));

app.post("/api/planner/threads", async (c) => {
  if (plannerTurnInFlight) return c.json({ error: "Wait for the current research turn to finish." }, 409);
  const body = (await c.req.json().catch(() => ({}))) as { repo?: string };
  activatePlannerThread(emptyPlannerSession(body.repo || plannerSession.repo || getFocusTarget().repo || "VerifyX"));
  return c.json({ ok: true, ...plannerSession, threads: listPlannerThreads(plannerSession.repo) });
});

app.post("/api/planner/threads/:id/open", (c) => {
  if (plannerTurnInFlight) return c.json({ error: "Wait for the current research turn to finish." }, 409);
  const id = c.req.param("id");
  if (plannerSession.id !== id) {
    const thread = loadPlannerThreads()[id];
    if (!thread) return c.json({ error: "Conversation not found." }, 404);
    activatePlannerThread(thread);
  }
  return c.json({ ok: true, ...plannerSession, threads: listPlannerThreads(plannerSession.repo) });
});

app.patch("/api/planner/threads/:id", async (c) => {
  const id = c.req.param("id");
  const title = String(((await c.req.json().catch(() => ({}))) as { title?: string }).title || "").trim().slice(0, 80);
  if (!title) return c.json({ error: "Give the conversation a title." }, 400);
  if (plannerSession.id === id) {
    plannerSession.title = title;
    savePlannerSessionToDisk(plannerSession);
  } else {
    const threads = loadPlannerThreads();
    if (!threads[id]) return c.json({ error: "Conversation not found." }, 404);
    threads[id].title = title;
    savePlannerThreads(threads);
  }
  return c.json({ ok: true, threads: listPlannerThreads(plannerSession.repo) });
});

app.delete("/api/planner/threads/:id", (c) => {
  const id = c.req.param("id");
  if (plannerSession.id === id) {
    if (plannerTurnInFlight) return c.json({ error: "Wait for the current research turn to finish." }, 409);
    const threads = loadPlannerThreads();
    const next = Object.values(threads)
      .filter((t) => t.repo === plannerSession.repo)
      .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))[0];
    if (next?.id) delete threads[next.id];
    savePlannerThreads(threads);
    plannerSession = next || emptyPlannerSession(plannerSession.repo);
    savePlannerSessionToDisk(plannerSession);
  } else {
    const threads = loadPlannerThreads();
    delete threads[id];
    savePlannerThreads(threads);
  }
  return c.json({ ok: true, ...plannerSession, threads: listPlannerThreads(plannerSession.repo) });
});

// Retry the last answer, or edit the last message and resend it (the old reply is discarded,
// including from the model's session, as in Claude Desktop).
app.post("/api/planner/chat/retry", async (c) => {
  if (plannerTurnInFlight) return c.json({ error: "A research turn is already running." }, 409);
  const body = (await c.req.json().catch(() => ({}))) as { text?: string; mode?: string; driver?: string };
  const lastUser = plannerSession.messages.map((m) => m.role).lastIndexOf("user");
  if (lastUser < 0) return c.json({ error: "Nothing to retry yet." }, 400);
  const text = String(body.text ?? plannerSession.messages[lastUser].text).trim();
  if (!text) return c.json({ error: "The message is empty." }, 400);
  plannerSession.messages = plannerSession.messages.slice(0, lastUser);
  plannerSession.claudeSessionId = null;
  savePlannerSessionToDisk(plannerSession);
  return app.request("/api/planner/chat", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(process.env.FACTORY_API_TOKEN ? { authorization: `Bearer ${process.env.FACTORY_API_TOKEN}` } : {}),
    },
    body: JSON.stringify({ repo: plannerSession.repo, message: text, mode: body.mode, driver: body.driver }),
  });
});

// Owner edits to the draft (title, body, labels, dependencies, order); re-checked on save.
app.put("/api/planner/draft", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { draftPlan?: PlannerSession["draftPlan"] };
  const draft = body.draftPlan;
  if (!draft?.epic?.title || !Array.isArray(draft.subtasks) || draft.subtasks.length === 0) {
    return c.json({ error: "A draft needs an epic title and at least one subtask." }, 400);
  }
  if (plannerTurnInFlight) return c.json({ error: "Wait for the current research turn to finish." }, 409);
  const config = loadConfig();
  const repoConfig = getRepoConfig(config, plannerSession.repo || getFocusTarget().repo || "VerifyX");
  const basePath = path.join(config.runtime.reposDir, repoConfig.name);
  plannerSession.draftPlan = {
    ...draft,
    planId: plannerSession.draftPlan?.planId || draft.planId,
    lint: lintPlan(draft, { basePath: fs.existsSync(basePath) ? basePath : null, readiness: checkIssueReadiness }),
  };
  plannerSession.published = null;
  savePlannerSessionToDisk(plannerSession);
  return c.json({ ok: true, ...plannerSession });
});

app.post("/api/planner/publish", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { repo?: string };
  // A partial publish (failure halfway) can be retried; markers make the retry reuse what exists.
  if (plannerSession.published?.epic?.number && !(plannerSession.published as { partial?: boolean }).partial) {
    return c.json({ ok: true, created: plannerSession.published, ...plannerSession });
  }
  if (!plannerSession.draftPlan) {
    return c.json({ error: "No draft plan ready to publish. Ask the planner to draft a plan first." }, 400);
  }
  try {
    const config = loadConfig();
    const repoKey = body.repo || plannerSession.repo || getFocusTarget().repo || "VerifyX";
    const repoConfig = getRepoConfig(config, repoKey);
    const created = await publishPlanToGitHub({
      repoConfig,
      plan: plannerSession.draftPlan,
      driver: plannerSession.draftPlan.driver || "claude",
      model: plannerSession.draftPlan.model || null,
      logger,
      state: getSharedStateStore(),
      onProgress: (partial: unknown) => {
        plannerSession.published = { ...(partial as object), partial: true } as PlannerSession["published"];
        savePlannerSessionToDisk(plannerSession);
      },
    });
    plannerSession.published = created;
    plannerSession.history = [
      {
        at: new Date().toISOString(),
        epicTitle: plannerSession.draftPlan.epic.title,
        epicNumber: created.epic?.number ?? null,
        subtasks: created.subtasks.length,
      },
      ...(plannerSession.history || []),
    ].slice(0, 20);
    savePlannerSessionToDisk(plannerSession);
    // A redesign started from "Needs you": the published plan replaces the original issue.
    const linked = plannerSession.linkedIssue;
    if (linked?.redesign && created.epic?.number) {
      const rc = getRepoConfig(loadConfig(), plannerSession.repo);
      if (linked.prNumber) await closePullRequest(rc.owner, rc.name, linked.prNumber, `Closing: superseded by the redesign in Epic #${created.epic.number}.`).catch(() => {});
      await closeIssue(rc.owner, rc.name, linked.number, `### Superseded by Epic #${created.epic.number}\n\nRedesigned in Research & Plan; the new plan replaces this issue.`).catch(() => {});
      getSharedStateStore().upsertItem(`${rc.owner}/${rc.name}`, linked.number, { stage: "completed", reason: `Superseded by Epic #${created.epic.number}` });
      linked.redesign = false;
      savePlannerSessionToDisk(plannerSession);
    }
    if (created.epic?.number) {
      pushShellMessage({
        ts: new Date().toISOString(),
        role: "system",
        text: `Owner approved & published Epic #${created.epic.number} (${plannerSession.draftPlan.epic.title}) with ${created.subtasks.length} subtask(s).`,
      });
    }
    return c.json({ ok: true, created, ...plannerSession });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error("planner_publish_failed", { error: msg });
    return c.json({ error: msg }, 500);
  }
});

app.post("/api/planner", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    repo?: string;
    goal?: string;
    constraints?: string;
    driver?: string;
    publish?: boolean;
  };
  const goal = String(body.goal || "").trim();
  if (!goal) {
    return c.json({ error: "Provide a goal or feature idea to research and plan." }, 400);
  }
  try {
    const config = loadConfig();
    const repoKey = body.repo || getFocusTarget().repo || "VerifyX";
    const repoConfig = getRepoConfig(config, repoKey);
    const result = await runResearchAndPlan({
      config,
      repoConfig,
      goal,
      constraints: body.constraints || "",
      driver: body.driver || "auto",
      publish: body.publish !== false,
      state: getSharedStateStore(),
      logger: logger.child({ purpose: "planner" }),
    });
    if (result.created?.epic?.number) {
      pushShellMessage({
        ts: new Date().toISOString(),
        role: "system",
        text: `Planner created Epic #${result.created.epic.number} (${result.epic.title}) with ${result.created.subtasks.length} subtask(s) via ${result.driver}/${result.model || "default"}.`,
      });
    }
    return c.json({ ok: true, ...result });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error("api_planner_failed", { error: msg });
    return c.json({ error: msg }, 500);
  }
});

app.post("/api/maintain/check", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    repo?: string;
    autoCreateIssues?: boolean;
  };
  try {
    const config = loadConfig();
    const repoKey = body.repo || getFocusTarget().repo || "VerifyX";
    const repoConfig = getRepoConfig(config, repoKey);
    const report = await runMaintainCheck({
      repoConfig,
      autoCreateIssues: Boolean(body.autoCreateIssues),
      state: getSharedStateStore(),
      activePipelineIssues: (getLiveAgentsSnapshot().pipelines || []).map((p) => p.issueNumber),
      logger,
    });
    return c.json(report);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error("api_maintain_failed", { error: msg });
    return c.json({ error: msg }, 500);
  }
});

app.get("/api/validate", async (c) => {
  try {
    const service = c.req.query("service") || "platform-idp";
    const tenant = c.req.query("tenant") || null;
    const report = await validateDeployedService({ service, tenant });
    return c.json(report, report.verdict === "PASS" ? 200 : 502);
  } catch (err) {
    logger.error("api_validate_failed", { error: err instanceof Error ? err.message : String(err) });
    return c.json({ error: err instanceof Error ? err.message : "Validation failed" }, 400);
  }
});

// When GitHub last delivered a signed event. While deliveries arrive, the poll below is only a safety net.
let lastWebhookAt = 0;
app.get("/api/webhooks/status", (c) => c.json({ lastDeliveryAt: lastWebhookAt ? new Date(lastWebhookAt).toISOString() : null, listening: webhooksAlive(lastWebhookAt) }));

// Verified GitHub webhook ingress -> durably dispatches into FactoryDirector
app.post("/webhooks/github", async (c) => {
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  const rawBody = await c.req.text();
  const signature = c.req.header("x-hub-signature-256");

  if (!verifyGitHubWebhookSignature(rawBody, signature, secret)) {
    logger.warn("github_webhook_rejected");
    return c.json({ error: "invalid_signature" }, 401);
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return c.json({ error: "invalid_json" }, 400);
  }

  const eventName = c.req.header("x-github-event") || "";
  const deliveryId = c.req.header("x-github-delivery") || "";
  lastWebhookAt = Date.now();
  // Redeliveries reuse the delivery ID: handle each delivery once.
  // The ID is persisted in SQLite, so a redelivery after a restart is recognised too.
  if (deliveryId && !getSharedStateStore().rememberWebhookDelivery(deliveryId)) {
    return c.json({ duplicate: true, deliveryId }, 200);
  }
  const config = loadConfig();
  {
    const rc = getRepoConfig(config, getFocusTarget().repo);
    const repoFull = `${rc.owner}/${rc.name}`;
    void wakeDurableFromWebhook(eventName, payload as Record<string, any>, repoFull, () =>
      (getSharedStateStore().listItems?.() || []).filter((it: any) => it.repo === repoFull && (it.stage === "merged" || it.stage === "monitoring_deploy") && it.durableAfterMerge).map((it: any) => it.issueNumber)
    ).catch(() => {});
  }
  const directive = routeGitHubWebhook(eventName, payload, config.labels.queued);
  // A queue label only starts work when the person who added it may triage the repository.
  if (directive?.action === "factory_pass" && eventName === "issues") {
    const repoFullName = String((payload.repository as { full_name?: string } | undefined)?.full_name || "");
    const sender = payload.sender as { login?: string; type?: string } | undefined;
    if (repoFullName && !(await senderMayQueue(repoFullName, sender, runCmd))) {
      logger.warn("webhook_untrusted_queue_label", { repo: repoFullName, sender: sender?.login || "" });
      return c.json({ ignored: true, reason: "the sender may not triage this repository" }, 200);
    }
  }

  if (!directive) {
    return c.json({ ignored: true, event: eventName }, 200);
  }

  // Deterministic routing with no LLM round-trip; the work runs in the background so the reply
  // lands well within GitHub's 10-second delivery timeout.
  if (directive.action === "factory_pass") {
    scheduleImmediateSlotRefill(`webhook:${directive.signalType}`, { force: true });
  } else if (directive.action === "refresh") {
    invalidateInboxRef();
  } else if (directive.action === "decisions") {
    invalidateInboxRef();
    void runCoordinator("webhook");
  } else {
    requestShepherd(directive.repoName, `webhook:${directive.signalType}`);
  }
  logger.info("github_webhook_routed", {
    event: eventName,
    repo: directive.repoName,
    action: directive.action,
    signal: directive.signalType,
    pr: directive.prNumber ?? null,
  });

  return c.json({ accepted: true, action: directive.action }, 202);
});


// Mount durable Flue agent routes: POST/GET /agents/factory/:id
app.route("/agents/factory", createAgentRouter(FactoryDirector));

// Optional built-in cron trigger (enable with FACTORY_CRON_ENABLED=true)
if (process.env.FACTORY_CRON_ENABLED === "true") {
  const schedule = process.env.FACTORY_CRON_SCHEDULE || "*/10 * * * *";
  const repo = process.env.FACTORY_REPO || "VerifyX";
  const epic = process.env.FACTORY_EPIC || "541";
  const directCron = process.env.FACTORY_CRON_DIRECT === "true";

  const runDirectPass = async (triggerReason: string) => {
    const config = loadConfig();
    const maxSlots = config.runtime.concurrency || 2;
    const focus = getFocusTarget();
    const repoConfig = getRepoConfig(config, focus.repo);
    const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
    const state = getSharedStateStore();
    const codingRuns = activeRuns.filter((r) => r.kind !== "shepherd");

    if (codingRuns.length >= maxSlots) {
      logger.info("cron_skipped_slots_full", { activeRuns: codingRuns.length, maxSlots });
      if (!activeRuns.some((r) => r.kind === "shepherd" && r.repo === repoFull)) {
        const shepEntry: ActiveRun = {
          id: `cron-shep-${Date.now().toString(36)}`,
          kind: "shepherd",
          repo: repoFull,
          epic: null,
          driver: "auto",
          startedAt: new Date().toISOString(),
        };
        activeRuns.push(shepEntry);
        let deployed = false;
        try {
          logger.info("cron_shepherd_only_start", { repo: focus.repo, reason: "coding_slots_full" });
          const outcomes = await shepherdOpenPrs({ config, repoConfig, state, logger });
          deployed = outcomes.some((outcome) => outcome.action === "deployed");
          logger.info("cron_shepherd_only_complete", { repo: focus.repo, count: outcomes.length, deployed });
        } catch (err) {
          logger.error("cron_shepherd_only_failed", { error: err instanceof Error ? err.message : String(err) });
        } finally {
          const idx = activeRuns.findIndex((r) => r.id === shepEntry.id);
          if (idx >= 0) activeRuns.splice(idx, 1);
        }
        if (deployed) await refillAfterDeploy(focus.repo);
      }
      return;
    }

    const runEntry: ActiveRun = {
      id: `cron-${Date.now().toString(36)}`,
      kind: "pass",
      repo: repoFull,
      epic: focus.epic,
      driver: "auto",
      startedAt: new Date().toISOString(),
    };
    activeRuns.push(runEntry);
    try {
      logger.info("cron_direct_pass_start", { repo: focus.repo, epic: focus.epic, reason: triggerReason });
      await runFactoryPassWatched({
        config,
        repoConfig,
        epicNumber: focus.epic,
        requireQueuedLabel: false,
        maxSubtasks: maxSlots - codingRuns.length,
        onEpicAdvance: (nextEpic: number, title: string) => {
          setFocusTarget({ epic: nextEpic });
          pushShellMessage({
            ts: new Date().toISOString(),
            role: "system",
            text: `Auto-advanced Active Focus to Epic #${nextEpic} (${title}).`,
          });
        },
        state,
        logger,
      });
    } finally {
      const idx = activeRuns.findIndex((r) => r.id === runEntry.id);
      if (idx >= 0) activeRuns.splice(idx, 1);
    }
  };

  new Cron(
    schedule,
    {
      protect: true,
      catch: (err) =>
        logger.error("cron_dispatch_failed", {
          error: err instanceof Error ? err.message : String(err),
        }),
    },
    async () => {
      if (directCron) {
        await runDirectPass("direct_mode");
        return;
      }
      try {
        await dispatch(FactoryDirector, {
          id: `factory-${repo.toLowerCase()}`,
          message: {
            kind: "signal",
            type: "schedule",
            body: `Scheduled factory tick: run run_factory_pass for repo ${repo} on epic ${epic} with maxSubtasks=1.`,
            attributes: {
              repo,
              epic,
              scheduledAt: new Date().toISOString(),
            },
          },
        });
      } catch (err) {
        logger.warn("cron_director_fallback_direct", {
          error: err instanceof Error ? err.message : String(err),
        });
        await runDirectPass("director_dispatch_error");
      }
    }
  );
  logger.info("cron_schedule_armed", { schedule, repo, epic, directCron });
}

// Standalone 24/7 Phase 6 Maintain Monitor cron (runs even when no PRs are merging)
if (process.env.FACTORY_MAINTAIN_CRON_ENABLED !== "false") {
  const maintainSchedule = process.env.FACTORY_MAINTAIN_CRON_SCHEDULE || "*/30 * * * *";
  new Cron(
    maintainSchedule,
    {
      protect: true,
      catch: (err) =>
        logger.error("maintain_cron_failed", {
          error: err instanceof Error ? err.message : String(err),
        }),
    },
    async () => {
      const config = loadConfig();
      const focus = getFocusTarget();
      const repoConfig = getRepoConfig(config, focus.repo);
      // Autonomy policy: learned and timed-out decisions are taken by the factory (never for alwaysAsk kinds).
      try {
        await runAutonomyPass({ config, repoConfig, entries: inboxNow().entries || [], api: { editIssueLabels, commentOnIssue }, logger });
      } catch {
        // best effort
      }
      // Recurring waste in agent runs becomes a papercut (Needs you), with its fix.
      try {
        recordWastePapercuts(config.runtime.stateFile, wasteReport({ days: 3 }));
      } catch {
        // best effort
      }
      await runMaintainCheck({
        repoConfig,
        autoCreateIssues: process.env.FACTORY_MAINTAIN_AUTO_CREATE_ISSUES !== "false",
        state: getSharedStateStore(),
        activePipelineIssues: (getLiveAgentsSnapshot().pipelines || []).map((p) => p.issueNumber),
        logger,
      });
    }
  );
  logger.info("maintain_cron_armed", { schedule: maintainSchedule });
}

// Daily self-learning lessons consolidation cron (cleans noise, merges near-duplicates, decays stale rules)
// Coordinator: check queued issues against the latest main before they are claimed (dependencies, gaps,
// owner questions), so issues are not picked up only to be blocked half way.
let coordinatorRunning = false;
async function runCoordinator(reason: string) {
  if (!isOn(loadConfig().runtime.stateFile, "coordinator")) return;
  if (coordinatorRunning) return { started: false, reason: "already running" };
  coordinatorRunning = true;
  const config = loadConfig();
  const repoConfig = getRepoConfig(config, getFocusTarget().repo);
  void coordinateQueue({ config, repoConfig, state: getSharedStateStore(), logger: logger.child({ purpose: "coordinator", reason }), force: reason === "manual" })
    .catch((err) => logger.warn("coordinator_failed", { error: err instanceof Error ? err.message : String(err) }))
    .finally(() => {
      coordinatorRunning = false;
    });
  return { started: true };
}
if (process.env.FACTORY_COORDINATOR !== "false") {
  new Cron(process.env.FACTORY_COORDINATOR_SCHEDULE || "*/30 * * * *", { protect: true }, () => {
    void runCoordinator("schedule");
  });
}
app.post("/api/coordinator/run", async (c) => c.json(await runCoordinator("manual"), 202));

// Operations for running unattended live in src/ops-routes.ts.
const { runFactoryPassWatched, inboxNow, invalidateInbox } = registerOps({ app, logger, getFocusTarget, getSharedStateStore, submitOwnerApproval, scheduleImmediateSlotRefill });
invalidateInboxRef = invalidateInbox;

// ---- "Needs you" -> discuss with the research agent, then act on the decision ----
app.post("/api/inbox/:issue/discuss", async (c) => {
  if (plannerTurnInFlight) return c.json({ error: "Wait for the current research turn to finish." }, 409);
  const issueNumber = Number.parseInt(c.req.param("issue"), 10);
  if (!Number.isFinite(issueNumber)) return c.json({ error: "Invalid issue number" }, 400);
  const body = (await c.req.json().catch(() => ({}))) as { repo?: string };
  const config = loadConfig();
  const repoKey = body.repo?.split("/").pop() || getFocusTarget().repo || "VerifyX";
  const repoConfig = getRepoConfig(config, repoKey);
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const item: Record<string, any> = getSharedStateStore().getItem(repoFull, issueNumber) || {};
  const [issue, comments, pr] = await Promise.all([
    fetchSingleIssue(repoConfig.owner, repoConfig.name, issueNumber).catch(() => null),
    fetchIssueComments(repoConfig.owner, repoConfig.name, issueNumber, 6).catch(() => []),
    item.prNumber ? fetchPrDetails(repoConfig.owner, repoConfig.name, item.prNumber).catch(() => null) : Promise.resolve(null),
  ]);
  const clean = (t: unknown, n: number) => String(t || "").replace(/<[^>]*>/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, n);
  const threads = ((pr as Record<string, any> | null)?.reviewThreads?.nodes || [])
    .filter((t: Record<string, any>) => !t.isResolved)
    .map((t: Record<string, any>) => `- \`${t.path || "?"}${t.line ? `:${t.line}` : ""}\`: ${clean(t.comments?.nodes?.[0]?.body, 400)}`);
  const title = String((issue as Record<string, any> | null)?.title || item.title || "");
  const seedMessage = [
    `I need to decide what to do with issue #${issueNumber} "${title}" in ${repoFull}. It is stuck. Help me understand why, then recommend one option.`,
    "",
    `**Status:** ${String(item.stage || "unknown").replaceAll("_", " ")}${item.reason ? ` — ${clean(item.reason, 600)}` : ""}`,
    item.prNumber ? `**PR:** #${item.prNumber}${item.prUrl ? ` (${item.prUrl})` : ""}` : "",
    (item.fixRejections || []).length ? `**Why the last fix attempts were not pushed:**\n${(item.fixRejections || []).map((r: string) => `- ${r}`).join("\n")}` : "",
    threads.length ? `**Open review findings:**\n${threads.join("\n")}` : "",
    (comments as Array<{ body?: string }>).length ? `**Recent comments:**\n${(comments as Array<{ body?: string }>).slice(-4).map((x) => `> ${clean(x.body, 300).replace(/\n/g, "\n> ")}`).join("\n\n")}` : "",
    `**Issue description (excerpt):**\n${clean((issue as Record<string, any> | null)?.body, 1500)}`,
    "",
    "Read the relevant code. Explain the root cause in plain words, then recommend exactly one of:",
    "1. **Retry with instructions**: write the exact instructions the fixer should follow.",
    "2. **Return to the queue**: start again from the saved progress.",
    "3. **Close**: duplicate, already done, or not worth doing (say why).",
    "4. **Redesign**: what the new plan should be (then I will ask you to draft it).",
  ]
    .filter(Boolean)
    .join("\n");
  const session = emptyPlannerSession(repoKey);
  session.title = `Decide #${issueNumber}: ${title.slice(0, 70)}`;
  session.linkedIssue = { number: issueNumber, prNumber: item.prNumber ?? null, title };
  activatePlannerThread(session);
  savePlannerSessionToDisk(plannerSession);
  return c.json({ ok: true, threadId: plannerSession.id, seedMessage });
});

app.post("/api/inbox/:issue/action", async (c) => {
  const issueNumber = Number.parseInt(c.req.param("issue"), 10);
  if (!Number.isFinite(issueNumber)) return c.json({ error: "Invalid issue number" }, 400);
  const body = (await c.req.json().catch(() => ({}))) as { repo?: string; action?: string; instructions?: string };
  const config = loadConfig();
  const repoKey = body.repo?.split("/").pop() || getFocusTarget().repo || "VerifyX";
  const repoConfig = getRepoConfig(config, repoKey);
  const { owner, name } = repoConfig;
  const repoFull = `${owner}/${name}`;
  const state = getSharedStateStore();
  const item: Record<string, any> = state.getItem(repoFull, issueNumber) || {};
  const note = String(body.instructions || "").trim();
  const labels = config.labels;
  try {
    switch (body.action) {
      case "retry":
        await submitOwnerApproval({ repoKey, issueNumber, comment: note || "Retry after a discussion in Research & Plan.", triggerRun: true });
        return c.json({ ok: true, message: `#${issueNumber} is being retried with your instructions` });
      case "requeue":
        if (item.prNumber) await closePullRequest(owner, name, item.prNumber, "Closing: returned to the queue after a discussion in Research & Plan. The work restarts from the saved progress.").catch(() => {});
        state.resetItem(repoFull, issueNumber);
        await editIssueLabels(owner, name, issueNumber, { add: [labels.queued], remove: [labels.blocked, labels.needsApproval, labels.inProgress, labels.readyForReview] });
        await commentOnIssue(owner, name, issueNumber, `### Back in the queue (decided in Research & Plan)${note ? `\n\n${note}` : ""}`).catch(() => {});
        finishIssuePipeline(repoFull, issueNumber);
        scheduleImmediateSlotRefill("inbox_requeue");
        return c.json({ ok: true, message: `#${issueNumber} is back in the queue` });
      case "close":
        if (item.prNumber) await closePullRequest(owner, name, item.prNumber, `Closing: issue #${issueNumber} was closed after a discussion in Research & Plan. The branch is kept.`).catch(() => {});
        await closeIssue(owner, name, issueNumber, `### Closed after a discussion in Research & Plan${note ? `\n\n${note}` : ""}`);
        state.upsertItem(repoFull, issueNumber, { stage: "completed", reason: note || "Closed after a discussion in Research & Plan" });
        finishIssuePipeline(repoFull, issueNumber);
        scheduleImmediateSlotRefill("inbox_close");
        return c.json({ ok: true, message: `#${issueNumber} is closed` });
      case "redesign":
        await editIssueLabels(owner, name, issueNumber, { add: [labels.needsApproval], remove: [labels.inProgress, labels.queued] });
        await commentOnIssue(owner, name, issueNumber, `### Being redesigned in Research & Plan${note ? `\n\n${note}` : ""}\n\nThe revised plan replaces this issue when it is published.`).catch(() => {});
        if (plannerSession.linkedIssue?.number === issueNumber) {
          plannerSession.linkedIssue.redesign = true;
          savePlannerSessionToDisk(plannerSession);
        }
        state.upsertItem(repoFull, issueNumber, { redesigning: true });
        return c.json({ ok: true, message: `Ask the research agent to draft the new plan for #${issueNumber}, then publish it; #${issueNumber} closes when it is published` });
      default:
        return c.json({ error: "Unknown action (retry, requeue, close or redesign)" }, 400);
    }
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
  }
});

// Owner override: merge a factory PR despite open review findings (threads answered and resolved, findings
// kept in a follow-up issue, branch protection respected).
app.post("/api/issues/:issueNumber/merge-anyway", async (c) => {
  const issueNumber = Number.parseInt(c.req.param("issueNumber"), 10);
  if (!Number.isFinite(issueNumber)) return c.json({ error: "Invalid issue number" }, 400);
  const body = (await c.req.json().catch(() => ({}))) as { repo?: string; reason?: string };
  const config = loadConfig();
  const repoConfig = getRepoConfig(config, body.repo?.split("/").pop() || getFocusTarget().repo);
  try {
    const result = await mergeAnyway({ config, repoConfig, state: getSharedStateStore(), issueNumber, reason: body.reason || "" });
    logger.info("owner_merge_anyway", { repo: `${repoConfig.owner}/${repoConfig.name}`, issue: issueNumber, ...result });
    scheduleImmediateSlotRefill("owner_merge_anyway");
    return c.json(result);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
  }
});

// Nightly: distil the day's findings into proposed rules (needs a few new findings; see FACTORY_RULE_LEARNING_MIN_FINDINGS).
if (process.env.FACTORY_RULE_LEARNING_CRON !== "false") {
  new Cron(process.env.FACTORY_RULE_LEARNING_SCHEDULE || "30 3 * * *", { protect: true }, () => {
    void runRuleLearning(getFocusTarget().repo, "nightly").catch(() => {});
  });
}

if (process.env.FACTORY_LESSONS_CONSOLIDATE_CRON !== "false") {
  new Cron(
    process.env.FACTORY_LESSONS_CONSOLIDATE_SCHEDULE || "0 3 * * *",
    { protect: true },
    () => {
      try {
        const config = loadConfig();
        const focus = getFocusTarget();
        const repoConfig = getRepoConfig(config, focus.repo);
        const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
        const store = new LessonsAndEvalsStore(
          path.join(path.dirname(config.runtime.stateFile), "lessons.json")
        );
        const report = store.consolidateLessons(repoFull);
        logger.info("lessons_daily_consolidation_complete", { repo: repoFull, ...report });
      } catch (err) {
        logger.warn("lessons_daily_consolidation_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  );
}

// Process-level resilience: a stray rejection in a background task must not take the factory
// down; an uncaught exception leaves unknown state, so log it and let the supervisor restart us
// (boot auto-resume then continues interrupted work from its checkpoints).
process.on("unhandledRejection", (reason) => {
  logger.error("unhandled_rejection", { error: reason instanceof Error ? reason.stack || reason.message : String(reason) });
});
process.on("uncaughtException", (err) => {
  logger.error("uncaught_exception", { error: err.stack || err.message });
  // Save the running agents' work first (the same checkpointing as a normal stop, bounded by its timeouts), then
  // exit non-zero so the supervisor restarts the factory. A second exception meanwhile waits for that work and exits.
  if (shuttingDown) return void process.exit(1);
  try {
    shutdown("uncaughtException", 1);
  } catch {
    process.exit(1);
  }
});

// Graceful shutdown: stop claiming work, reap worker containers so none keep editing worktrees
// unsupervised, then exit within the platform's stop grace period. State is already durable.
// Drain before a redeploy (npm run redeploy): stop claiming new work and report how many agents are still running, so
// the image is only replaced once they have finished (a redeploy then never kills an agent mid-turn).
// The count covers work the run list does not show: steps the workflow engine resumed after a restart, and agents
// inside durable PR Pilot steps. Counting only the run list reported 0 for those and they were killed mid-turn.
app.get("/api/drain", (c) => c.json({ claimsOn: isOn(loadConfig().runtime.stateFile, "claims"), activeAgents: drainNow() }));
app.post("/api/drain", (c) => {
  setSwitch(loadConfig().runtime.stateFile, "claims", false);
  logger.warn("factory_draining", { activeAgents: drainNow() });
  return c.json({ draining: true, activeAgents: drainNow() });
});

// Pause: the owner stops all agent work and keeps it; the server stays up. Resume continues every issue from its
// saved work. The order matters: work is switched off first (so nothing new starts and a stopped agent is read as
// "paused", not as a failure), then the worker containers are stopped, then every worktree is saved.
let pauseInfo: { at: string; saved: Array<Record<string, unknown>>; stopped: number } | null = null;
app.get("/api/pause", (c) => {
  const config = loadConfig();
  const paused = isPaused(config.runtime.stateFile);
  return c.json({ paused, ...(paused && pauseInfo ? pauseInfo : {}), running: drainNow() });
});
app.post("/api/pause", async (c) => {
  const config = loadConfig();
  const state = getSharedStateStore();
  setPaused(config.runtime.stateFile, true);
  logger.warn("factory_paused_by_owner", { running: drainNow() });
  const stopped = config.runtime.executionMode === "docker" ? await cleanupOrphanWorkerContainers(logger).catch(() => 0) : 0;
  // A moment for the stopped runs to unwind before their worktrees are read.
  await new Promise((r) => setTimeout(r, 1500));
  const saved = await saveWorkInProgress({
    items: state.listItems?.() || [],
    worktreeFor: (it: Record<string, any>) => path.join(config.runtime.worktreesDir, `${getRepoConfig(config, String(it.repo).split("/").pop()).name}-issue-${it.issueNumber}`),
    exists: (dir: string) => fs.existsSync(dir),
    save: saveCheckpoint,
    record: (it: Record<string, any>, patch: Record<string, unknown>) => state.upsertItem(it.repo, it.issueNumber, patch),
  });
  pauseInfo = { at: new Date().toISOString(), saved, stopped: Number(stopped) || 0 };
  invalidateInboxRef();
  logger.warn("factory_paused_work_saved", { stopped: pauseInfo.stopped, issues: saved.map((s) => s.issue), saved: saved.filter((s) => s.saved).length });
  return c.json({ paused: true, ...pauseInfo });
});
app.post("/api/resume-work", (c) => {
  const config = loadConfig();
  setPaused(config.runtime.stateFile, false);
  setSwitch(config.runtime.stateFile, "claims", true);
  pauseInfo = null;
  logger.warn("factory_resumed_by_owner", {});
  const repo = getFocusTarget().repo;
  requestShepherd(repo, "resumed_by_owner");
  scheduleImmediateSlotRefill("resumed_by_owner", { force: true });
  return c.json({ paused: false });
});

// Flue's server entry has its own SIGTERM handler that exits as soon as Flue has stopped. Any exit during shutdown
// waits for the factory's own shutdown work (checkpointing active agents) first, so redeploys never lose agent work.
const realExit = process.exit.bind(process);
let shutdownWork: Promise<unknown> | null = null;
process.exit = ((code?: number) => {
  if (shutdownWork) {
    void shutdownWork.finally(() => realExit(code));
    return undefined as never;
  }
  return realExit(code);
}) as typeof process.exit;

function shutdown(signal: string, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  markFactoryStopping();
  logger.warn("factory_shutdown", { signal, activeRuns: activeRuns.length });
  shutdownWork = (async () => {
    // 1. Keep every active agent's work: checkpoint its worktree and mark the issue interrupted, so the restart
    //    continues where it stopped (an interrupted Gate B rework keeps its defect list).
    const config = loadConfig();
    const state = getSharedStateStore();
    const active = (state.listItems?.() || []).filter((it: Record<string, any>) => ["implementing", "gate_a", "gate_b", "gate_b_rework", "gate_a_passed", "creating_pr"].includes(it.stage));
    const saves = active.map(async (it: Record<string, any>) => {
      const rc = getRepoConfig(config, String(it.repo).split("/").pop());
      const worktreePath = path.join(config.runtime.worktreesDir, `${rc.name}-issue-${it.issueNumber}`);
      state.upsertItem(it.repo, it.issueNumber, { interruptedAt: new Date().toISOString() });
      if (!fs.existsSync(worktreePath)) return;
      const r = await saveCheckpoint({ worktreePath, issueNumber: it.issueNumber }).catch(() => null);
      if (r?.saved) state.upsertItem(it.repo, it.issueNumber, { checkpointSha: r.sha, checkpointAt: new Date().toISOString() });
    });
    const graceSec = Number(process.env.FACTORY_SHUTDOWN_CHECKPOINT_SEC) || 45;
    await Promise.race([Promise.allSettled(saves), new Promise((r) => setTimeout(r, graceSec * 1000))]);
    logger.warn("factory_shutdown_checkpointed", { issues: active.map((it: Record<string, any>) => it.issueNumber) });
    // 2. Then stop the worker containers, so none keeps editing a worktree unsupervised.
    const reap = config.runtime.executionMode === "docker" ? cleanupOrphanWorkerContainers(logger) : Promise.resolve(0);
    await Promise.race([reap, new Promise((r) => setTimeout(r, 10_000))]);
  })();
  void shutdownWork.finally(() => setTimeout(() => realExit(exitCode), 200));
}
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));

// While PRs are open, merging, or deploying, re-check them every minute (webhooks usually arrive
// first; this catches anything missed) instead of waiting for the 10-minute cron.
const inflightPollSec = Number.parseInt(process.env.FACTORY_INFLIGHT_POLL_SEC ?? "60", 10);
if (Number.isFinite(inflightPollSec) && inflightPollSec > 0) {
  const inFlightStages = new Set(["pr_open", "ready_for_review", "merged", "monitoring_deploy"]);
  let pollTick = 0;
  setInterval(() => {
    // GitHub is delivering events: poll every fifth time only (FACTORY_INFLIGHT_POLL_SLOW_EVERY), as a safety net.
    pollTick += 1;
    if (!shouldPoll(pollTick, lastWebhookAt)) return;
    const repos = new Set(
      getSharedStateStore()
        .listItems()
        .filter((item) => inFlightStages.has(item.stage))
        .map((item) => String(item.repo || "").split("/").pop() || "")
    );
    for (const repo of repos) if (repo) requestShepherd(repo, "in_flight_poll");
  }, inflightPollSec * 1000).unref();
}

// Automatically discover which subscriptions have valid quota shortly after boot,
// and optionally auto-resume any pipelines interrupted mid-flight by a container restart.
armQuotaReopens();

if (process.env.FACTORY_AUTO_PROBE !== "false") {
  setTimeout(() => {
    void (async () => {
      try {
        const config = loadConfig();
        // Orphan worker containers were already removed at start-up, before the durable engine started.
        await orphanWorkersReaped;
        const focus = getFocusTarget();
        const repoConfig = getRepoConfig(config, focus.repo);
        const basePath = await ensureBaseRepo(config.runtime.reposDir, repoConfig);
        const state = getSharedStateStore();
        await probeDrivers({
          config,
          state,
          logger,
          worktreePath: basePath,
          baseRepoPath: basePath,
        });
        armQuotaReopens();
        if (process.env.CLOUDFLARE_READONLY_API_TOKEN) {
          const cloudflare = await probeCloudflareMcp();
          logger.info("cloudflare_mcp_probe", { ok: cloudflare.ok, codeMode: cloudflare.codeMode });
        }
        const awsToken = await ensureAwsMcpAccessToken();
        if (awsToken) {
          const aws = await probeAwsMcp(awsToken);
          logger.info("aws_mcp_probe", { ok: aws.ok, codeMode: aws.codeMode });
        }

        if (process.env.FACTORY_AUTO_RESUME_ON_BOOT !== "false") {
          // Leases survive process death for up to 2h; without clearing, resumes hit issue_leased_elsewhere
          // and durable pipelines exit immediately (active cards flash then disappear).
          // Already done at start-up, before the engine started; repeated here for anything it missed.
          const lateCleared = state.clearOrphanLeases?.({ self: LEASE_HOLDER }) ?? 0;
          if (lateCleared > 0) logger.info("orphan_issue_leases_cleared", { count: lateCleared });
          const clearedLeases = bootClearedLeases + lateCleared;
          const maxSlots = config.runtime.concurrency || 2;
          const freeSlots = Math.max(0, maxSlots - busySlots());
          // Issues owned by a durable run are resumed by the engine (it re-delivers the interrupted step); only when the
          // engine could not start are they resumed directly here. After orphan leases are cleared the prior durable
          // run is gone — drop the flag so boot resume can fill coding slots again.
          const durableOk = await Promise.race([durableBoot, new Promise<boolean>((r) => setTimeout(() => r(false), 150_000))]);
          // A durable run that is still running owns its issue: the engine re-delivers its interrupted step. Release the
          // issue to direct resume only when that run has ended (or its status is unknown and its lease was orphaned).
          const owned = state.listItems().filter((it: Record<string, any>) => it.durableIssueRun);
          const runStatus = new Map<string, string | null>();
          if (durableOk) await Promise.all(owned.map(async (it: Record<string, any>) => runStatus.set(`${it.repo}#${it.issueNumber}`, await durableIssueRunStatus(it.repo, it.issueNumber))));
          const resumable = state.listItems().filter((it: Record<string, any>) => {
            if (!it.durableIssueRun) return true;
            const status = runStatus.get(`${it.repo}#${it.issueNumber}`);
            if (durableOk && (status === "running" || status === "pending" || (status == null && clearedLeases === 0))) return false;
            state.upsertItem(it.repo, it.issueNumber, { durableIssueRun: false });
            return true;
          });
          // With an epic in focus, only its own interrupted issues are restarted directly here. Other interrupted work
          // goes through the normal claim order (focus first) on the pass that follows; restarting it directly put
          // another epic's issue back in a slot after every restart.
          let focusNumbers: Set<number> | null = null;
          if (focus.epic) {
            const fr = getRepoConfig(config, focus.repo);
            const epic = await fetchEpicWithSubIssues(fr.owner, fr.name, Number(focus.epic)).catch(() => null);
            const subs = (epic as { subIssues?: Array<{ number: number }> } | null)?.subIssues;
            if (Array.isArray(subs)) focusNumbers = new Set(subs.map((s) => Number(s.number)));
          }
          if (isPaused(config.runtime.stateFile)) {
            logger.info("boot_resume_skipped_paused", {});
            return;
          }
          const interrupted = selectBootResumeItems(focusNumbers ? resumable.filter((it: Record<string, any>) => focusNumbers!.has(Number(it.issueNumber))) : resumable, freeSlots);

          if (interrupted.length > 0) {
            const { assignments } = selectDistributedDrivers({
              config,
              state,
              count: interrupted.length,
              role: "implementer",
            });
            logger.info("boot_auto_resume_start", {
              count: interrupted.length,
              issues: interrupted.map((i) => i.issueNumber),
            });

            interrupted.forEach((item, idx) => {
              const assigned = assignments[idx];
              const repoKey = String(item.repo || "").split("/").pop() || focus.repo;
              const itemRepoConfig = getRepoConfig(config, repoKey);
              const itemRepoFull = `${itemRepoConfig.owner}/${itemRepoConfig.name}`;
              if (isIssueAlreadyRunning(itemRepoFull, item.issueNumber) || !reserveGlobalIssueClaim(itemRepoFull, item.issueNumber)) return;
              const runEntry: ActiveRun = {
                id: `boot-resume-${item.issueNumber}-${Date.now().toString(36)}`,
                kind: "pass",
                repo: itemRepoFull,
                epic: focus.epic,
                issueNumber: item.issueNumber,
                driver: assigned?.primary || config.runtime.implementerDriver,
                startedAt: new Date().toISOString(),
              };
              activeRuns.push(runEntry);
              void (async () => {
                try {
                  const resumeConfig = assigned
                    ? {
                        ...config,
                        runtime: {
                          ...config.runtime,
                          implementerDriver: assigned.primary,
                          implementerFailover: assigned.failover,
                        },
                      }
                    : config;
                  await runFactoryPassWatched({
                    config: resumeConfig,
                    repoConfig: itemRepoConfig,
                    epicNumber: focus.epic,
                    requireQueuedLabel: false,
                    maxSubtasks: 1,
                    concurrency: 1,
                    bypassDeployWait: true,
                    targetIssueNumber: item.issueNumber,
                    state: getSharedStateStore(),
                    logger,
                  });
                } catch (err) {
                  logger.error("boot_auto_resume_issue_failed", {
                    issue: item.issueNumber,
                    error: err instanceof Error ? err.message : String(err),
                  });
                } finally {
                  releaseGlobalIssueClaim(itemRepoFull, item.issueNumber);
                  const i = activeRuns.findIndex((r) => r.id === runEntry.id);
                  if (i >= 0) activeRuns.splice(i, 1);
                  scheduleImmediateSlotRefill("boot_resume_done");
                }
              })();
            });
          }
          // If boot resume left slots empty (or only filled some), claim more work up to concurrency.
          scheduleImmediateSlotRefill("boot_fill_free_slots", { force: true });
        }
      } catch (err) {
        logger.warn("startup_driver_probe_skipped", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();
  }, 5000).unref();
}

export default app;
