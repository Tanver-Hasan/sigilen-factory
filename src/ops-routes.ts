// Operations for running unattended: watchdog, start-up self-test, login checks, backups, the "Needs you" inbox
// (with bulk actions), the daily digest and the weekly report. Registered on the app by src/app.ts.
import path from "node:path";
import { Cron } from "croner";
import type { Hono } from "hono";
import { sendFactoryAlert } from "./alerts.mjs";
import { getRepoConfig, loadConfig } from "./config.mjs";
import { coordinatorStatus, markTriage, readyToQueue } from "./coordinator.mjs";
import { finishIssuePipeline, getLiveAgentsSnapshot } from "./drivers/stream-tracker.mjs";
import { listAttempts } from "./evals.mjs";
import { closeIssue, closePullRequest, commentOnIssue, editIssueLabels, fetchOpenIssuesByLabel } from "./github.mjs";
import { backupState, buildInbox, checkCredentials, createWatchdog, digestText, runSelfTest, weeklyReport } from "./ops.mjs";
import { runFactoryPass } from "./orchestrator.mjs";
import { ruleStoreFor } from "./rule-store.mjs";

export interface OpsDeps {
  app: Hono;
  logger: { info: (...a: any[]) => void; warn: (...a: any[]) => void; error: (...a: any[]) => void };
  getFocusTarget: () => { repo: string };
  getSharedStateStore: () => any;
  submitOwnerApproval: (args: { repoKey: string; issueNumber: number; comment: string; triggerRun?: boolean }) => Promise<unknown>;
  scheduleImmediateSlotRefill: (reason: string) => void;
}

export function registerOps({ app, logger, getFocusTarget, getSharedStateStore, submitOwnerApproval, scheduleImmediateSlotRefill }: OpsDeps) {
  // ---- Operations: watchdog, self-test, login checks, backups, "Needs you" inbox and daily digest ----
  const opsAlert = (a: { event: string; title: string; detail: string; severity?: string }) =>
    sendFactoryAlert({ event: a.event, title: a.title, detail: a.detail, kind: a.severity || "error" });
  const watchdog = createWatchdog({ alert: opsAlert });
  let lastSelfTest: Awaited<ReturnType<typeof runSelfTest>> | null = null;
  let lastCredentials: Awaited<ReturnType<typeof checkCredentials>> | null = null;
  async function runFactoryPassWatched(args: Parameters<typeof runFactoryPass>[0]) {
    try {
      const out = await runFactoryPass(args);
      let queued = 0;
      if (!(out?.results || []).length && !out?.waitingOnOpenPrs) {
        queued = (await fetchOpenIssuesByLabel(args.repoConfig.owner, args.repoConfig.name, args.config.labels.queued).catch(() => [])).length;
      }
      watchdog.recordPass(out, { queued });
      return out;
    } catch (err) {
      watchdog.recordError("factory_pass_failed", err);
      throw err;
    }
  }
  async function selfTestNow() {
    const config = loadConfig();
    const repoConfig = getRepoConfig(config, getFocusTarget().repo);
    const clis = [...new Set([config.runtime.implementerDriver, ...String(config.runtime.implementerFailover || "").split(",")].map((d) => String(d || "").trim()).filter(Boolean))]
      .map((d) => ({ claude: "claude", cursor: "agent", devin: "devin", antigravity: "agy" })[d] || d);
    const local = config.runtime.executionMode === "local";
    lastSelfTest = await runSelfTest({
      repoConfig,
      queuedLabel: config.labels.queued,
      clis: local ? clis : [],
      fetchQueue: fetchOpenIssuesByLabel,
      workerImage: local ? null : config.runtime.workerImage,
      imageClis: local ? [] : clis,
    });
    if (!lastSelfTest.ok) await opsAlert({ event: "self_test_failed", title: "Factory self-test failed", detail: lastSelfTest.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join("; ") });
    return lastSelfTest;
  }
  async function credentialsNow() {
    lastCredentials = await checkCredentials();
    if (lastCredentials.warnings.length) await opsAlert({ event: "credentials_expiring", title: "Factory logins need attention", detail: lastCredentials.warnings.map((w) => `${w.name}: ${w.detail}`).join("; "), severity: "warning" });
    return lastCredentials;
  }
  let waitingCache: { at: number; repo: string; issues: Array<Record<string, any>> } = { at: 0, repo: "", issues: [] };
  async function refreshWaiting(force = false) {
    const config = loadConfig();
    const repoConfig = getRepoConfig(config, getFocusTarget().repo);
    const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
    if (!force && waitingCache.repo === repoFull && Date.now() - waitingCache.at < 60_000) return;
    const issues = await fetchOpenIssuesByLabel(repoConfig.owner, repoConfig.name, config.labels.needsApproval).catch(() => null);
    if (issues) waitingCache = { at: Date.now(), repo: repoFull, issues };
  }
  function inboxNow() {
    const config = loadConfig();
    const repoConfig = getRepoConfig(config, getFocusTarget().repo);
    const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
    let rulesPending = 0;
    try {
      rulesPending = ruleStoreFor(config.runtime.stateFile).list(repoFull).filter((p: Record<string, any>) => p.status === "pending").length;
    } catch {
      // no rule store yet
    }
    return buildInbox({
      items: (getSharedStateStore().listItems?.() || []).filter((it: Record<string, any>) => it.repo === repoFull),
      rulesPending,
      coordinator: coordinatorStatus(config.runtime.stateFile, repoFull),
      credentials: lastCredentials,
      watchdog: watchdog.status(),
      selfTest: lastSelfTest,
      waitingIssues: waitingCache.repo === repoFull ? waitingCache.issues : [],
      readyToQueue: readyToQueue(config.runtime.stateFile, repoFull),
    });
  }
  setTimeout(() => void selfTestNow().catch(() => {}), 10_000);
  setTimeout(() => void credentialsNow().catch(() => {}), 20_000);
  setInterval(() => watchdog.checkPipelines(getLiveAgentsSnapshot().pipelines || []), 5 * 60_000);
  new Cron(process.env.FACTORY_CREDENTIALS_SCHEDULE || "0 7 * * *", { protect: true }, () => {
    void credentialsNow().catch(() => {});
    void selfTestNow().catch(() => {});
  });
  new Cron(process.env.FACTORY_BACKUP_SCHEDULE || "15 2 * * *", { protect: true }, () => {
    try {
      const res = backupState(path.dirname(loadConfig().runtime.stateFile), { keep: Number(process.env.FACTORY_BACKUP_KEEP) || 14 });
      logger.info("state_backup_done", res);
    } catch (err) {
      watchdog.recordError("state_backup_failed", err);
    }
  });
  new Cron(process.env.FACTORY_DIGEST_SCHEDULE || "0 8 * * *", { protect: true }, async () => {
    await refreshWaiting(true);
    const inbox = inboxNow();
    void opsAlert({ event: "daily_digest", title: "Factory daily digest", detail: digestText(inbox), severity: "info" });
  });
  function weeklyReportNow() {
    const config = loadConfig();
    const repoConfig = getRepoConfig(config, getFocusTarget().repo);
    const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
    const state = getSharedStateStore();
    return weeklyReport({ attempts: listAttempts(state, { repo: repoFull, limit: 2000 }), items: (state.listItems?.() || []).filter((it: Record<string, any>) => it.repo === repoFull) });
  }
  new Cron(process.env.FACTORY_WEEKLY_REPORT_SCHEDULE || "0 8 * * 1", { protect: true }, () => {
    void opsAlert({ event: "weekly_report", title: "Factory weekly report", detail: weeklyReportNow().text, severity: "info" });
  });
  app.get("/api/report/weekly", (c) => c.json(weeklyReportNow()));
  app.get("/api/inbox", async (c) => {
    await refreshWaiting();
    return c.json(inboxNow());
  });
  // Bulk actions from "Needs you": approve, defer, close, or queue several issues at once.
  app.post("/api/inbox/bulk", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { repo?: string; issues?: number[]; action?: string };
    const config = loadConfig();
    const repoKey = body.repo?.split("/").pop() || getFocusTarget().repo || "VerifyX";
    const repoConfig = getRepoConfig(config, repoKey);
    const { owner, name } = repoConfig;
    const repoFull = `${owner}/${name}`;
    const state = getSharedStateStore();
    const labels = config.labels;
    const issues = (body.issues || []).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 50);
    if (!issues.length || !["approve", "defer", "close", "queue"].includes(String(body.action))) return c.json({ error: "Choose issues and an action (approve, defer, close or queue)" }, 400);
    const failed: number[] = [];
    for (const n of issues) {
      try {
        const item: Record<string, any> = state.getItem(repoFull, n) || {};
        if (body.action === "approve") await submitOwnerApproval({ repoKey, issueNumber: n, comment: "Approved to proceed." });
        else if (body.action === "queue") await editIssueLabels(owner, name, n, { add: [labels.queued] });
        else if (body.action === "defer") {
          await editIssueLabels(owner, name, n, { add: ["deferred"], remove: [labels.needsApproval, labels.queued, labels.blocked] });
          await commentOnIssue(owner, name, n, "### Deferred (via Mission Control)\n\nLeft out of the queue. Remove the `deferred` label to bring it back.").catch(() => {});
        } else {
          if (item.prNumber) await closePullRequest(owner, name, item.prNumber, `Closing: issue #${n} was closed in Mission Control. The branch is kept.`).catch(() => {});
          await closeIssue(owner, name, n, "### Closed via Mission Control\n\nClosed in a bulk action from Needs you.");
          state.upsertItem(repoFull, n, { stage: "completed", reason: "Closed via Mission Control" });
          finishIssuePipeline(repoFull, n);
        }
      } catch {
        failed.push(n);
      }
    }
    markTriage(config.runtime.stateFile, repoFull, issues.filter((n) => !failed.includes(n)), String(body.action));
    await refreshWaiting(true);
    scheduleImmediateSlotRefill("inbox_bulk");
    return c.json({ ok: failed.length === 0, done: issues.length - failed.length, failed });
  });
  // Re-checks logins too, so fixed tokens clear from "Needs you" right away.
  app.post("/api/self-test", async (c) => {
    await credentialsNow().catch(() => null);
    return c.json(await selfTestNow());
  });
  app.get("/api/health", (c) => {
    const ok = lastSelfTest?.ok !== false;
    // busy: pipelines mid-run; self-update waits for them so no agent work is cut off.
    const busy = (getLiveAgentsSnapshot().pipelines || []).filter((p: Record<string, any>) => ["implementing", "gate_a", "bugbot", "gate_b", "creating_pr"].includes(p.phase)).length;
    return c.json({ ok, busy, selfTest: lastSelfTest, credentials: lastCredentials, watchdog: watchdog.status() }, ok ? 200 : 503);
  });

  /** An owner action changed what waits for them: re-read GitHub on the next inbox load. */
  const invalidateInbox = () => {
    waitingCache.at = 0;
  };
  return { runFactoryPassWatched, inboxNow, invalidateInbox };
}
