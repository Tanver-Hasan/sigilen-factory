import { runCmd } from "./exec.mjs";
// Operations for running unattended: watchdog, start-up self-test, login checks, backups, the "Needs you" inbox
// (with bulk actions), the daily digest and the weekly report. Registered on the app by src/app.ts.
import path from "node:path";
import { Cron } from "croner";
import type { Hono } from "hono";
import { sendFactoryAlert } from "./alerts.mjs";
import { getRepoConfig, loadConfig, renderPrompt } from "./config.mjs";
import { coordinatorStatus, markTriage, readyToQueue } from "./coordinator.mjs";
import { finishIssuePipeline, getLiveAgentsSnapshot } from "./drivers/stream-tracker.mjs";
import { listAttempts } from "./evals.mjs";
import { closeIssue, closePullRequest, commentOnIssue, editIssueLabels, fetchIssueComments, fetchOpenIssues, fetchOpenIssuesByLabel, fetchPrDetails, fetchSingleIssue } from "./github.mjs";
import { reconcileAll } from "./reconcile.mjs";
import { groundworkPlan } from "./groundwork.mjs";
import { buildResearchQueue, researchState } from "./research-queue.mjs";
import { isPaused } from "./pause.mjs";
import { researchInFlight } from "./unblock-research.mjs";
import { researchBudgetStatus } from "./project-knowledge.mjs";
import { diagnoseIssue, summarizeHealth } from "./diagnose.mjs";
import { getLogDirectory, readLogs } from "./logger.mjs";
import { downtimeWindows, issueTime, readWindow, summarizeTime } from "./time-report.mjs";
import { usedBuildSlots } from "./drivers/stream-tracker.mjs";
import { SWITCHES, isOn, readSwitches, setSwitch } from "./switches.mjs";
import { listPapercuts, resolvePapercut } from "./papercuts.mjs";
import { recentAutomaticDecisions } from "./autonomy.mjs";
import { OWNER_TASK_LABEL, delegateComment, delegateGuard, duplicateFactoryPrs, parseDelegateDecision, recordDelegated } from "./delegate.mjs";
import { recordUpload, restoreDrill } from "./offsite-backup.mjs";
import { backupState, buildBlockedList, buildInbox, buildIssueContext, checkCredentials, cliVersions, createWatchdog, digestText, freeDiskGb, latestBackupDir, parseSuggestion, runSelfTest, uploadBackup, validateRepoConfig, verifyBackup, weeklyReport } from "./ops.mjs";
import fs from "node:fs";
import { driverAvailability, helperDriverOrder, invokeAgent } from "./drivers/index.mjs";
import { extractFinalJson } from "./gates.mjs";
import { runFactoryPass } from "./orchestrator.mjs";
import { ruleStoreFor } from "./rule-store.mjs";
import { parkedGroup, parkedLabelsFor } from "./parking.mjs";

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
  let lowDiskAlerted = false;
  async function runFactoryPassWatched(args: Parameters<typeof runFactoryPass>[0]) {
    const free = freeDiskGb(path.dirname(args.config.runtime.stateFile));
    const minFree = Number(process.env.FACTORY_MIN_FREE_GB ?? 10);
    if (free !== null && minFree > 0 && free < minFree) {
      if (!lowDiskAlerted) void opsAlert({ event: "low_disk", title: "Low disk space: new work paused", detail: `${free.toFixed(1)} GB free (minimum ${minFree} GB). Free space (old worktrees, Docker images) to resume.`, severity: "critical" });
      lowDiskAlerted = true;
      return { results: [], skipped: [], paused: "low_disk", freeGb: Math.round(free * 10) / 10 } as any;
    }
    lowDiskAlerted = false;
    if (!isOn(args.config.runtime.stateFile, "claims")) return { results: [], skipped: [], paused: "switched_off" } as any;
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
    const configProblems = validateRepoConfig(repoConfig);
    lastSelfTest.checks.push({ name: "config", ok: configProblems.length === 0, detail: configProblems.join("; ").slice(0, 400) || "valid" });
    if (configProblems.length) lastSelfTest.ok = false;
    // A CLI that changed version can change its output format: say so, so the first runs are watched.
    const versionsFile = path.join(path.dirname(config.runtime.stateFile), "cli-versions.json");
    const versionsNow = cliVersions(lastSelfTest);
    let versionsBefore: Record<string, string> = {};
    try {
      versionsBefore = JSON.parse(fs.readFileSync(versionsFile, "utf8"));
    } catch {
      // first run
    }
    const changed = Object.entries(versionsNow).filter(([cli, v]) => versionsBefore[cli] && versionsBefore[cli] !== v).map(([cli, v]) => `${cli}: ${versionsBefore[cli]} -> ${v}`);
    if (Object.keys(versionsNow).length) fs.writeFileSync(versionsFile, JSON.stringify({ ...versionsBefore, ...versionsNow }, null, 2));
    if (changed.length) void opsAlert({ event: "cli_updated", title: "Agent CLI updated", detail: `${changed.join("; ")}. Watch the next runs; a new version can change its output.`, severity: "info" });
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
      papercuts: listPapercuts(config.runtime.stateFile),
      parkedLabels: parkedLabelsFor(repoConfig, config.runtime.stateFile),
      parkGroup: (labels: string[]) => parkedGroup(labels, repoConfig, parkedLabelsFor(repoConfig, config.runtime.stateFile)),
    });
  }
  setTimeout(() => void selfTestNow().catch(() => {}), 10_000);
  setTimeout(() => void credentialsNow().catch(() => {}), 20_000);
  setInterval(() => watchdog.checkPipelines(getLiveAgentsSnapshot().pipelines || []), 5 * 60_000);
  new Cron(process.env.FACTORY_CREDENTIALS_SCHEDULE || "0 7 * * *", { protect: true }, () => {
    void credentialsNow().catch(() => {});
    void selfTestNow().catch(() => {});
  });
  // Weekly restore drill: the newest off-machine backup is downloaded, decrypted and integrity-checked.
  new Cron(process.env.FACTORY_RESTORE_DRILL_SCHEDULE || "45 3 * * 0", { protect: true }, () => {
    if (!process.env.FACTORY_BACKUP_REPO) return;
    void restoreDrill({ stateDir: path.dirname(loadConfig().runtime.stateFile) })
      .then((d) => logger[d.ok ? "info" : "warn"]("restore_drill", { ok: d.ok, problems: d.problems?.slice(0, 5) }))
      .catch(() => {});
  });
  new Cron(process.env.FACTORY_BACKUP_SCHEDULE || "15 2 * * *", { protect: true }, () => {
    try {
      getSharedStateStore().pruneEvents?.(90);
      const res = backupState(path.dirname(loadConfig().runtime.stateFile), { keep: Number(process.env.FACTORY_BACKUP_KEEP) || 14 });
      logger.info("state_backup_done", res);
      // The durable workflows' Postgres goes into the same backup (pg_dump through Docker; skipped when not running).
      void (async () => {
        const ps = await runCmd("docker", ["ps", "-q", "--filter", "label=com.docker.compose.service=workflow-postgres"], { timeoutMs: 30_000 });
        const id = String(ps.stdout || "").trim().split("\n")[0];
        if (ps.code !== 0 || !id) return;
        const dump = await runCmd("docker", ["exec", id, "pg_dump", "-U", "world", "-d", "world", "--no-owner"], { timeoutMs: 300_000 });
        if (dump.code === 0) fs.writeFileSync(path.join(res.dir, "workflow-db.sql"), String(dump.stdout || ""));
        logger.info("workflow_db_backup", { ok: dump.code === 0 });
      })().catch(() => {});
      if (process.env.FACTORY_BACKUP_REPO) {
        void uploadBackup({ dir: res.dir, repo: process.env.FACTORY_BACKUP_REPO })
          .then((up) => {
            recordUpload(path.dirname(loadConfig().runtime.stateFile), { day: path.basename(res.dir), uploaded: up.uploaded, skipped: up.skipped, encrypted: Boolean(process.env.FACTORY_BACKUP_KEY) });
            logger.info("state_backup_uploaded", { repo: process.env.FACTORY_BACKUP_REPO, ...up });
            if (up.skipped.length) watchdog.recordError("state_backup_upload_partial", new Error(`not uploaded: ${up.skipped.join(", ")}`));
          })
          .catch((err) => watchdog.recordError("state_backup_upload_failed", err));
      }
    } catch (err) {
      watchdog.recordError("state_backup_failed", err);
    }
  });
  let lastBackupCheck: { at: string; ok: boolean; problems: string[] } | null = null;
  new Cron(process.env.FACTORY_BACKUP_VERIFY_SCHEDULE || "0 6 * * 0", { protect: true }, () => {
    const res = verifyBackup(latestBackupDir(path.dirname(loadConfig().runtime.stateFile)));
    lastBackupCheck = { at: new Date().toISOString(), ...res };
    if (!res.ok) void opsAlert({ event: "backup_verify_failed", title: "The latest factory backup did not pass its restore check", detail: res.problems.join("; "), severity: "warning" });
  });
  new Cron(process.env.FACTORY_DIGEST_SCHEDULE || "0 8 * * *", { protect: true }, async () => {
    await refreshWaiting(true);
    const inbox = inboxNow();
    const auto = recentAutomaticDecisions(loadConfig().runtime.stateFile);
    const autoNote = auto.length ? `\n\nDecided automatically in the last day:\n${auto.map((a: { issue: number; action: string; why: string }) => `- #${a.issue}: ${a.action} (${a.why})`).join("\n")}` : "";
    void opsAlert({ event: "daily_digest", title: "Factory daily digest", detail: `${digestText(inbox)}${autoNote}`, severity: "info" });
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
  // Every 10 minutes: compare factory labels and records with GitHub and fix safe contradictions.
  let lastReconcile: { at: string; fixed: Array<{ issue: number; why: string }> } | null = null;
  new Cron(process.env.FACTORY_RECONCILE_SCHEDULE || "*/10 * * * *", { protect: true }, async () => {
    try {
      const config = loadConfig();
      if (!isOn(config.runtime.stateFile, "reconcile")) return;
      const repoConfig = getRepoConfig(config, getFocusTarget().repo);
      const openIssues = await fetchOpenIssues(repoConfig.owner, repoConfig.name, 500);
      lastReconcile = await reconcileAll({ config, repoConfig, state: getSharedStateStore(), openIssues, livePipelines: getLiveAgentsSnapshot().pipelines || [], editLabels: editIssueLabels, logger });
      // One open factory pull request per issue: duplicates (a race's losing draft, an earlier attempt) are closed.
      const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
      const res = await runCmd("gh", ["pr", "list", "-R", repoFull, "--state", "open", "--limit", "100", "--json", "number,headRefName,updatedAt"], { timeoutMs: 60_000 });
      const prs = res.code === 0 ? JSON.parse(res.stdout || "[]") : [];
      for (const dup of duplicateFactoryPrs(prs, (n) => getSharedStateStore().getItem(repoFull, n)?.prNumber)) {
        await closePullRequest(repoConfig.owner, repoConfig.name, dup.number, `Closing: pull request #${dup.keep} carries the work for issue #${dup.issue}; this one duplicates it. The branch is kept.`).catch(() => {});
        logger.info("duplicate_factory_pr_closed", { pr: dup.number, issue: dup.issue, kept: dup.keep });
      }
    } catch (err) {
      watchdog.recordError("reconcile_failed", err);
    }
  });
  app.get("/api/reconcile", (c) => c.json(lastReconcile || { at: null, fixed: [] }));
  // One issue's full history: attempts, failures, key pipeline events, comments, merge.
  app.get("/api/issues/:issue/timeline", async (c) => {
    const n = Number.parseInt(c.req.param("issue"), 10);
    if (!Number.isFinite(n)) return c.json({ error: "Invalid issue number" }, 400);
    const config = loadConfig();
    const repoConfig = getRepoConfig(config, getFocusTarget().repo);
    const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
    const state = getSharedStateStore();
    const item: Record<string, any> = state.getItem(repoFull, n) || {};
    const events: Array<{ at: string; kind: string; text: string }> = [];
    const add = (at: unknown, kind: string, text: unknown) => {
      if (typeof at === "string" && at) events.push({ at, kind, text: String(text || "").replace(/\s+/g, " ").slice(0, 300) });
    };
    for (const a of listAttempts(state, { repo: repoFull, limit: 2000 }).filter((x: Record<string, any>) => x.issueNumber === n)) add(a.startedAt, "attempt", `Attempt${a.outcome ? `: ${a.outcome}` : " started"}`);
    for (const f of item.failures || []) add(f.at, "failure", `${f.stage}${f.check ? ` (${f.check})` : ""}: ${f.text}`);
    // The durable event log: stage changes, factory actions on GitHub, warnings and errors (kept 90 days).
    for (const e of state.listEvents(repoFull, n, 400)) {
      const d = e.data || {};
      if (e.type === "comment") continue; // the comments themselves are listed below
      if (e.type === "stage") add(e.at, "stage", `${d.from || "?"} → ${d.to}${d.reason ? ` (${d.reason})` : ""}`);
      else if (e.type === "log") add(e.at, `log:${d.level || "info"}`, `${d.event}${d.driver ? ` · ${d.driver}` : ""}${d.reason ? ` · ${d.reason}` : ""}${d.error ? ` · ${d.error}` : ""}`);
      else if (e.type === "durable_step") add(e.at, `step:${d.status}`, `${d.step}: ${d.status} (${Math.round((Number(d.ms) || 0) / 60_000)} min)${d.detail ? ` · ${d.detail}` : ""}`);
      else if (e.type === "labels") add(e.at, "labels", `${(d.add || []).map((l: string) => `+${l}`).join(" ")} ${(d.remove || []).map((l: string) => `-${l}`).join(" ")}`.trim());
      else add(e.at, e.type, d.number ? `PR #${d.number}` : d.heading || "");
    }
    for (const cm of await fetchIssueComments(repoConfig.owner, repoConfig.name, n, 30).catch(() => [])) add(cm.createdAt, "comment", (cm.body || "").split("\n").find((x: string) => x.trim()) || "");
    if (item.mergedAt) add(item.mergedAt, "merged", `PR #${item.prNumber} merged`);
    events.sort((x, y) => x.at.localeCompare(y.at));
    return c.json({ issue: n, stage: item.stage || null, pr: item.prNumber ?? null, events: events.slice(-150) });
  });

  // Runtime switches for risky features (no rebuild needed).
  app.get("/api/switches", (c) => {
    const current = readSwitches(loadConfig().runtime.stateFile) as Record<string, unknown>;
    return c.json({ switches: Object.entries(SWITCHES).map(([name, label]) => ({ name, label, on: typeof current[name] === "boolean" ? current[name] : true })) });
  });
  app.post("/api/switches", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { name?: string; on?: boolean };
    try {
      setSwitch(loadConfig().runtime.stateFile, String(body.name), Boolean(body.on));
      logger.info("switch_changed", { name: body.name, on: Boolean(body.on) });
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });
  app.get("/api/papercuts", (c) => c.json({ papercuts: listPapercuts(loadConfig().runtime.stateFile) }));
  app.post("/api/papercuts/:id/resolve", (c) => c.json({ ok: resolvePapercut(loadConfig().runtime.stateFile, decodeURIComponent(c.req.param("id"))) }));
  app.get("/api/inbox", async (c) => {
    await refreshWaiting();
    return c.json(inboxNow());
  });
  // Bulk actions from "Needs you": approve, defer, close, or queue several issues at once.
  app.post("/api/inbox/bulk", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { repo?: string; issues?: number[]; action?: string; comment?: string };
    const note = String(body.comment || "").trim();
    const config = loadConfig();
    const repoKey = body.repo?.split("/").pop() || getFocusTarget().repo || "Sigilen";
    const repoConfig = getRepoConfig(config, repoKey);
    const { owner, name } = repoConfig;
    const repoFull = `${owner}/${name}`;
    const state = getSharedStateStore();
    const labels = config.labels;
    const issues = (body.issues || []).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 50);
    if (!issues.length || !["approve", "defer", "close", "queue", "park", "unpark"].includes(String(body.action))) return c.json({ error: "Choose issues and an action (approve, defer, close, queue, park or unpark)" }, 400);
    const failed: number[] = [];
    for (const n of issues) {
      try {
        const item: Record<string, any> = state.getItem(repoFull, n) || {};
        if (body.action === "approve") await submitOwnerApproval({ repoKey, issueNumber: n, comment: "Approved to proceed." });
        else if (body.action === "queue") {
          await editIssueLabels(owner, name, n, { add: [labels.queued], remove: [labels.needsApproval] });
          if (note) await commentOnIssue(owner, name, n, `### Queued (via Mission Control)\n\n${note}`).catch(() => {});
        }
        else if (body.action === "park") {
          await editIssueLabels(owner, name, n, { add: ["horizon:later"], remove: ["unparked", labels.queued] });
          if (note) await commentOnIssue(owner, name, n, `### Parked for later (via Mission Control)\n\n${note}`).catch(() => {});
        }
        else if (body.action === "unpark") await editIssueLabels(owner, name, n, { add: ["unparked"] });
        else if (body.action === "defer") {
          await editIssueLabels(owner, name, n, { add: ["deferred"], remove: [labels.needsApproval, labels.queued, labels.blocked] });
          await commentOnIssue(owner, name, n, `### Deferred (via Mission Control)\n\n${note ? `${note}\n\n` : ""}Left out of the queue. Remove the \`deferred\` label to bring it back.`).catch(() => {});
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
    const freeGb = freeDiskGb(path.dirname(loadConfig().runtime.stateFile));
    return c.json({ ok, busy, freeGb: freeGb === null ? null : Math.round(freeGb * 10) / 10, backupCheck: lastBackupCheck, selfTest: lastSelfTest, credentials: lastCredentials, watchdog: watchdog.status() }, ok ? 200 : 503);
  });

  // Groundwork: every waiting issue, the work it is really waiting for, and what state that work is in (cached 1 minute).
  let groundworkCache: { at: number; repo: string; body: Record<string, any> | null } = { at: 0, repo: "", body: null };
  async function loadGroundwork(): Promise<Record<string, any>> {
    const config = loadConfig();
    const repoConfig = getRepoConfig(config, getFocusTarget().repo);
    const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
    if (groundworkCache.repo === repoFull && groundworkCache.body && Date.now() - groundworkCache.at < 60_000) return groundworkCache.body;
    const items = (getSharedStateStore().listItems?.() || []).filter((it: Record<string, any>) => it.repo === repoFull);
    const numbers = [...new Set(items.filter((it: Record<string, any>) => it.stage === "waiting_dependency").flatMap((it: Record<string, any>) => (it.waitingOn || []).map(Number)))].filter(Boolean).slice(0, 60) as number[];
    const issues = new Map<number, any>();
    await Promise.all(numbers.map(async (n) => {
      const found = await fetchSingleIssue(repoConfig.owner, repoConfig.name, n).catch(() => null);
      if (found) issues.set(n, found);
    }));
    const plan = groundworkPlan({ items, repoFull, issues, labels: config.labels, parkedLabels: repoConfig.parking?.labels || [] });
    const body = { repo: repoFull, at: new Date().toISOString(), ...plan };
    groundworkCache = { at: Date.now(), repo: repoFull, body };
    return body;
  }
  app.get("/api/groundwork", async (c) => c.json(await loadGroundwork()));

  // Pipeline health: for every unfinished issue, what it is doing and, if nothing, why. Worst first.
  async function diagnosisContext() {
    const config = loadConfig();
    const repoConfig = getRepoConfig(config, getFocusTarget().repo);
    const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
    const state = getSharedStateStore();
    const snap = getLiveAgentsSnapshot();
    const ground = await loadGroundwork().catch(() => ({ waiting: [], roots: [] }));
    const rootStatus: Record<string, string> = Object.fromEntries((ground.roots || []).map((r: Record<string, any>) => [String(r.issue), r.status]));
    const rootsOf = new Map<number, number[]>((ground.waiting || []).map((w: Record<string, any>) => [w.issue, w.roots]));
    const holdsUp = new Map<number, number[]>((ground.roots || []).map((r: Record<string, any>) => [r.issue, r.holdsUp]));
    const pipelines = snap.pipelines || [];
    const slots = { used: usedBuildSlots({ pipelines, stageOf: (p: Record<string, any>) => state.getItem(p.repo, p.issueNumber)?.stage }), max: Number(config.runtime.concurrency) || 2 };
    const one = (item: Record<string, any>, eventLimit = 60) =>
      diagnoseIssue({
        item,
        events: state.listEvents(repoFull, item.issueNumber, eventLimit),
        live: {
          pipeline: pipelines.find((p: Record<string, any>) => p.repo === repoFull && p.issueNumber === item.issueNumber) || null,
          workers: (snap.workers || []).filter((w: Record<string, any>) => Number(w.issue ?? w.issueNumber) === item.issueNumber),
        },
        drivers: state.data?.driverCooldowns || {},
        groundwork: { roots: rootsOf.get(item.issueNumber), rootStatus, holdsUp: holdsUp.get(item.issueNumber) || [] },
        slots,
        claimsOn: isOn(config.runtime.stateFile, "claims"),
        researchPending: researchState(item, { running: researchInFlight() }),
        paused: isPaused(config.runtime.stateFile),
      });
    return { repoFull, state, one, slots };
  }
  app.get("/api/pipelines/health", async (c) => {
    const { repoFull, state, one, slots } = await diagnosisContext();
    const items = (state.listItems?.() || []).filter((it: Record<string, any>) => it.repo === repoFull && it.issueNumber);
    return c.json({ repo: repoFull, at: new Date().toISOString(), slots, ...summarizeHealth(items.map((it: Record<string, any>) => one(it))) });
  });
  // Where time went: per pipeline and in total, with the time the factory itself was not running taken out.
  let timeCache: { at: number; key: string; body: Record<string, any> | null } = { at: 0, key: "", body: null };
  function timeReport(hours: number) {
    const config = loadConfig();
    const repoConfig = getRepoConfig(config, getFocusTarget().repo);
    const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
    const key = `${repoFull}|${hours}`;
    if (timeCache.key === key && timeCache.body && Date.now() - timeCache.at < 60_000) return timeCache.body;
    const now = Date.now();
    const since = now - hours * 3_600_000;
    const state = getSharedStateStore();
    const { byIssue, times } = readWindow({ logDir: getLogDirectory() || "", since, now });
    const windows = downtimeWindows(times);
    const items = (state.listItems?.() || []).filter((it: Record<string, any>) => it.repo === repoFull && it.issueNumber);
    const list = items
      .map((it: Record<string, any>) => issueTime({ issue: it.issueNumber, title: it.title || "", stage: it.stage || "", events: state.listEvents(repoFull, it.issueNumber, 2000), logs: byIssue.get(it.issueNumber) || [], windows, since, now }))
      .filter((t: Record<string, any>) => t.totalMin > 0 || Object.keys(t.agents).length > 0)
      .sort((a: Record<string, any>, b: Record<string, any>) => (b.byKind.building || 0) - (a.byKind.building || 0) || b.totalMin - a.totalMin);
    const body = {
      repo: repoFull,
      at: new Date(now).toISOString(),
      hours,
      downtime: windows.map((w) => ({ from: new Date(w.from).toISOString(), to: new Date(w.to).toISOString(), min: Math.round((w.to - w.from) / 60_000) })),
      summary: summarizeTime(list, { windows, from: since, to: now }),
      pipelines: list,
    };
    timeCache = { at: now, key, body };
    return body;
  }
  app.get("/api/pipelines/time", (c) => {
    const hours = Math.max(1, Math.min(Number(c.req.query("hours")) || 24, 14 * 24));
    return c.json(timeReport(hours));
  });

  // One issue, everything needed to investigate it: the diagnosis, its record, its event log and its log lines.
  app.get("/api/issues/:issue/trace", async (c) => {
    const n = Number.parseInt(c.req.param("issue"), 10);
    if (!Number.isFinite(n)) return c.json({ error: "Invalid issue number" }, 400);
    const { repoFull, state, one } = await diagnosisContext();
    const item: Record<string, any> = state.getItem(repoFull, n) || { repo: repoFull, issueNumber: n, stage: "untracked" };
    const days = Math.max(1, Math.min(Number(c.req.query("days")) || 7, 14));
    return c.json({
      repo: repoFull,
      issue: n,
      diagnosis: one(item, 200),
      item,
      events: state.listEvents(repoFull, n, 400),
      logs: readLogs({ issue: n, days, limit: 1000 }),
    });
  });

  // The Blocked screen: blocked runs plus issues only labelled factory:blocked on GitHub (cached 1 minute).
  let blockedCache: { at: number; repo: string; issues: Array<Record<string, any>> } = { at: 0, repo: "", issues: [] };
  app.get("/api/blocked", async (c) => {
    const config = loadConfig();
    const repoConfig = getRepoConfig(config, getFocusTarget().repo);
    const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
    if (blockedCache.repo !== repoFull || Date.now() - blockedCache.at > 60_000) {
      const issues = await fetchOpenIssuesByLabel(repoConfig.owner, repoConfig.name, config.labels.blocked).catch(() => null);
      if (issues) blockedCache = { at: Date.now(), repo: repoFull, issues };
    }
    const items = (getSharedStateStore().listItems?.() || []).filter((it: Record<string, any>) => it.repo === repoFull);
    const running = researchInFlight();
    return c.json({ repo: repoFull, ...buildBlockedList({ items, labelledIssues: blockedCache.repo === repoFull ? blockedCache.issues : [], withResearch: (it: Record<string, any>) => researchState(it, { running }) }) });
  });

  // The research agent's queue: what waits for it, what it is researching, what it decided and what became of it.
  app.get("/api/research/queue", (c) => {
    const config = loadConfig();
    const repoConfig = getRepoConfig(config, getFocusTarget().repo);
    const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
    const items = (getSharedStateStore().listItems?.() || []).filter((it: Record<string, any>) => it.repo === repoFull);
    const hours = Math.max(1, Math.min(Number(c.req.query("hours")) || 72, 14 * 24));
    return c.json({ repo: repoFull, at: new Date().toISOString(), ...buildResearchQueue({ items, repoFull, running: researchInFlight(), budget: researchBudgetStatus(config.runtime.stateFile), recentHours: hours }) });
  });

  // Per-issue decision help for "Needs you": the full context (no model), and a quick AI summary + suggestion.
  async function issueContextFor(issueNumber: number, commentLimit = 6) {
    const config = loadConfig();
    const repoConfig = getRepoConfig(config, getFocusTarget().repo);
    const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
    const item: Record<string, any> = getSharedStateStore().getItem(repoFull, issueNumber) || {};
    const [issue, comments, pr] = await Promise.all([
      fetchSingleIssue(repoConfig.owner, repoConfig.name, issueNumber).catch(() => null),
      fetchIssueComments(repoConfig.owner, repoConfig.name, issueNumber, commentLimit).catch(() => []),
      item.prNumber ? fetchPrDetails(repoConfig.owner, repoConfig.name, item.prNumber).catch(() => null) : Promise.resolve(null),
    ]);
    return { config, repoConfig, repoFull, ctx: buildIssueContext({ issue, comments, item, pr }) };
  }
  app.get("/api/inbox/:issue/context", async (c) => {
    const n = Number.parseInt(c.req.param("issue"), 10);
    if (!Number.isFinite(n)) return c.json({ error: "Invalid issue number" }, 400);
    const { ctx } = await issueContextFor(n);
    return c.json(ctx);
  });
  const suggestions = new Map<string, { at: number; data: ReturnType<typeof parseSuggestion> }>();
  /** One suggestion (cached 30 minutes, or 6 hours when precomputed); throws with a readable reason on failure. */
  async function suggestFor(n: number, refresh = false, ttlMs = 30 * 60_000) {
    const { config, repoConfig, repoFull, ctx } = await issueContextFor(n);
    const key = `${repoFull}#${n}`;
    const cached = suggestions.get(key);
    if (cached && !refresh && Date.now() - cached.at < ttlMs) return { ...cached.data, cached: true };
    const base = path.join(config.runtime.reposDir, repoConfig.name);
    const res = await invokeAgent({
      config,
      state: getSharedStateStore(),
      logger,
      role: "verifier",
      tier: "fast",
      readOnly: true,
      prompt: renderPrompt("owner-suggestion", { REPO: repoFull, ISSUE_NUMBER: n, CONTEXT: ctx.markdown }),
      worktreePath: base,
      baseRepoPath: base,
      driverOrder: helperDriverOrder(config),
    });
    if (!res.ok) {
      const why = driverAvailability(getSharedStateStore(), helperDriverOrder(config));
      throw new Error(`${res.rateLimited ? "No CLI could take the request" : "The suggestion run failed"} (${why}). Try again, or re-check the CLIs in Subscriptions.`);
    }
    const data = parseSuggestion(extractFinalJson(res.stdout));
    suggestions.set(key, { at: Date.now(), data });
    return data;
  }

  app.post("/api/inbox/:issue/suggest", async (c) => {
    const n = Number.parseInt(c.req.param("issue"), 10);
    if (!Number.isFinite(n)) return c.json({ error: "Invalid issue number" }, 400);
    const body = (await c.req.json().catch(() => ({}))) as { refresh?: boolean };
    try {
      return c.json(await suggestFor(n, Boolean(body.refresh)));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 503);
    }
  });

  // Decisions waiting on the owner: suggestions are computed ahead of time (one at a time), grouped by recommendation
  // for bulk accept, summarised in a daily digest, and optionally auto-approved for owner-chosen low-risk labels.
  const waitingIssues = async () =>
    ((await inboxNow()) as { entries?: Array<{ issue?: number; kind?: string }> }).entries?.filter((e) => e.issue && (e.kind === "decision" || e.kind === "blocked")).map((e) => Number(e.issue)) || [];
  async function precomputeSuggestions(limit = 25) {
    let done = 0;
    for (const n of (await waitingIssues()).slice(0, limit)) {
      // Precomputed suggestions last a day (FACTORY_SUGGESTION_TTL_HOURS): each is an agent run on a subscription.
      const data = await suggestFor(n, false, (Number(process.env.FACTORY_SUGGESTION_TTL_HOURS) || 24) * 3_600_000).catch(() => null);
      if (data && !("cached" in data)) done++;
      if (data) await applyAutoApprovePolicy(n, data as { recommendation?: string; reason?: string }).catch(() => {});
    }
    return done;
  }
  async function applyAutoApprovePolicy(n: number, data: { recommendation?: string; reason?: string }) {
    const allowed = String(process.env.FACTORY_AUTO_APPROVE_LABELS || "").split(",").map((l) => l.trim()).filter(Boolean);
    if (!allowed.length || data.recommendation !== "approve") return;
    const { repoConfig } = await issueContextFor(n);
    const res = await runCmd("gh", ["issue", "view", String(n), "-R", `${repoConfig.owner}/${repoConfig.name}`, "--json", "labels"], { timeoutMs: 30_000 });
    const labels: string[] = res.code === 0 ? (JSON.parse(res.stdout || "{}").labels || []).map((l: { name: string }) => l.name) : [];
    const hit = labels.find((l) => allowed.includes(l));
    if (!hit) return;
    await submitOwnerApproval({ repoKey: repoConfig.name, issueNumber: n, comment: `Auto-approved by policy (label \`${hit}\` is in FACTORY_AUTO_APPROVE_LABELS). Suggestion: ${String(data.reason || "").slice(0, 300)}` });
    logger.info("decision_auto_approved", { issue: n, label: hit });
  }
  const groupedSuggestions = async () => {
    const items = [];
    for (const n of await waitingIssues()) {
      const { repoFull } = await issueContextFor(n);
      const cached = suggestions.get(`${repoFull}#${n}`);
      if (cached) items.push({ issue: n, ...(cached.data as Record<string, unknown>), at: new Date(cached.at).toISOString() });
    }
    const groups: Record<string, number[]> = {};
    for (const it of items) (groups[String((it as { recommendation?: string }).recommendation || "discuss")] ||= []).push(it.issue);
    return { items, groups };
  };
  app.get("/api/inbox/suggestions", async (c) => c.json(await groupedSuggestions()));

  // Nightly end-to-end check against the sandbox repo (real CLIs, real GitHub): opens a trivial issue and waits for it
  // to be built, merged and closed. Runs on the factory host (the CLIs and their logins live here), alerts on failure.
  const e2e: { at: string | null; ok: boolean | null; detail: string } = { at: null, ok: null, detail: "" };
  const runE2e = async () => {
    if (!process.env.E2E_SANDBOX_REPO) return { skipped: "E2E_SANDBOX_REPO is not set" };
    const res = await runCmd(process.execPath, [path.join(process.cwd(), "scripts", "e2e-sandbox.mjs")], {
      timeoutMs: ((Number(process.env.E2E_TIMEOUT_MIN) || 60) + 5) * 60_000,
      env: { ...process.env, FACTORY_URL: `http://127.0.0.1:${process.env.PORT || 3000}` },
    });
    Object.assign(e2e, { at: new Date().toISOString(), ok: res.code === 0, detail: String(res.stdout || res.stderr || "").trim().split("\n").slice(-3).join(" | ").slice(0, 400) });
    logger.info("e2e_sandbox_done", { ok: e2e.ok });
    if (!e2e.ok) await sendFactoryAlert({ event: "e2e_sandbox_failed", title: "The nightly sandbox end-to-end check failed", detail: e2e.detail }).catch(() => {});
    return e2e;
  };
  new Cron(process.env.FACTORY_E2E_CRON || "30 2 * * *", { protect: true }, () => void runE2e().catch(() => {}));
  app.get("/api/e2e/last", (c) => c.json(e2e));
  app.post("/api/e2e/run", async (c) => c.json(await runE2e()));
  app.post("/api/inbox/suggest-all", async (c) => c.json({ computed: await precomputeSuggestions() }));

  // Delegated decisions (FACTORY_DELEGATE_DECISIONS=true): the factory answers Needs you itself. Questions and blocked
  // work get a decision from an agent that follows the owner's rules (prompts/owner-delegate.md); issues the
  // coordinator found ready are queued. Every decision is written on the issue with how to undo it. Steps that need
  // the owner's own hands are labelled owner-task and leave Needs you.
  async function delegateDecisions(limit = Number(process.env.FACTORY_DELEGATE_PER_PASS) || 6) {
    if (process.env.FACTORY_DELEGATE_DECISIONS !== "true") return { decided: [], queued: [] };
    logger.info("delegate_pass_start", {});
    const config = loadConfig();
    const repoConfig = getRepoConfig(config, getFocusTarget().repo);
    const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
    const { owner, name } = repoConfig;
    const labels = config.labels;
    const stateFile = config.runtime.stateFile;
    const decided: Array<{ issue: number; decision: string }> = [];
    for (const n of (await waitingIssues()).slice(0, 40)) {
      if (decided.length >= limit) break;
      const guard = delegateGuard(stateFile, repoFull, n);
      if (guard === "wait") continue;
      let d = guard === "owner_task" ? { decision: "owner_task", instructions: "The factory decided this issue three times and it came back each time. Please look at it yourself.", reason: "Deciding it again would only loop." } : null;
      if (!d) {
        // All recent comments: an earlier owner decision on the issue is binding and must be read (the last six
        // missed one on #474, and the delegate decided the runbook's location the other way).
        const { ctx } = await issueContextFor(n, 30);
        const base = path.join(config.runtime.reposDir, repoConfig.name);
        const res = await invokeAgent({ config, state: getSharedStateStore(), logger, role: "verifier", tier: "standard", readOnly: true, prompt: renderPrompt("owner-delegate", { REPO: repoFull, ISSUE_NUMBER: n, CONTEXT: ctx.markdown }), worktreePath: base, baseRepoPath: base, driverOrder: helperDriverOrder(config) }).catch(() => null);
        d = res?.ok ? parseDelegateDecision(extractFinalJson(res.stdout)) : null;
        if (!d) {
          logger.warn("delegate_no_decision", { issue: n, ok: Boolean(res?.ok), rateLimited: Boolean(res?.rateLimited) });
          continue;
        }
      }
      const comment = delegateComment(d as { decision: string; instructions: string; reason: string });
      try {
        if (d.decision === "approve") {
          await submitOwnerApproval({ repoKey: repoConfig.name, issueNumber: n, comment });
        } else if (d.decision === "close") {
          const item = getSharedStateStore().getItem(repoFull, n) || {};
          if (item.prNumber) await closePullRequest(owner, name, item.prNumber, `Closing: issue #${n} was closed by the factory's delegated decision. The branch is kept.`).catch(() => {});
          await closeIssue(owner, name, n, comment);
        } else if (d.decision === "defer") {
          await editIssueLabels(owner, name, n, { add: ["deferred"], remove: [labels.needsApproval, labels.queued, labels.blocked] });
          await commentOnIssue(owner, name, n, comment).catch(() => {});
        } else {
          await editIssueLabels(owner, name, n, { add: [OWNER_TASK_LABEL], remove: [labels.needsApproval, labels.queued, labels.blocked] });
          await commentOnIssue(owner, name, n, comment).catch(() => {});
        }
        recordDelegated(stateFile, repoFull, n, { decision: d.decision, reason: d.reason });
        decided.push({ issue: n, decision: d.decision });
      } catch (err) {
        logger.warn("delegate_decision_failed", { issue: n, error: err instanceof Error ? err.message : String(err) });
      }
    }
    // Issues the coordinator found ready are queued; the epic order decides when each starts.
    const parked = new Set(parkedLabelsFor(repoConfig, stateFile));
    const queued: number[] = [];
    for (const r of readyToQueue(stateFile, repoFull).slice(0, Number(process.env.FACTORY_DELEGATE_QUEUE_PER_PASS) || 20)) {
      const issue = await fetchSingleIssue(owner, name, r.number).catch(() => null);
      const names = ((issue?.labels || []) as Array<string | { name?: string }>).map((l) => (typeof l === "string" ? l : l?.name || ""));
      if (!issue || String(issue.state || "OPEN").toUpperCase() !== "OPEN" || names.includes(labels.queued) || names.includes("deferred") || names.includes(OWNER_TASK_LABEL)) continue;
      if (names.some((l) => parked.has(l)) && !names.includes("unparked")) continue;
      await editIssueLabels(owner, name, r.number, { add: [labels.queued], remove: [labels.needsApproval] }).catch(() => {});
      queued.push(r.number);
    }
    if (decided.length || queued.length) logger.info("delegate_pass_done", { repo: repoFull, decided, queued });
    return { decided, queued };
  }
  app.post("/api/inbox/delegate", async (c) => c.json(await delegateDecisions()));
  new Cron(process.env.FACTORY_DELEGATE_CRON || "*/15 * * * *", { protect: true }, () =>
    void delegateDecisions().catch((err) => logger.error("delegate_pass_failed", { error: err instanceof Error ? err.message : String(err) }))
  );
  if (process.env.FACTORY_PRECOMPUTE_SUGGESTIONS !== "false") {
    new Cron(process.env.FACTORY_PRECOMPUTE_SUGGESTIONS_CRON || "*/30 * * * *", { protect: true }, () => void precomputeSuggestions().catch(() => {}));

  }
  new Cron(process.env.FACTORY_DECISION_DIGEST_CRON || "0 9 * * *", { protect: true }, async () => {
    const { items, groups } = await groupedSuggestions().catch(() => ({ items: [], groups: {} as Record<string, number[]> }));
    const waiting = await waitingIssues().catch(() => []);
    if (!waiting.length) return;
    const lines = Object.entries(groups).map(([rec, ns]) => `${rec}: ${ns.map((n) => `#${n}`).join(", ")}`);
    await sendFactoryAlert({ event: "decision_digest", title: `${waiting.length} decision(s) waiting for you`, detail: `${lines.join("\n") || "No suggestions yet"}\n(${items.length} with a suggestion; accept a group from Needs you)` }).catch(() => {});
  });

  /** An owner action changed what waits for them: re-read GitHub on the next inbox / Blocked load. */
  const invalidateInbox = () => {
    waitingCache.at = 0;
    blockedCache.at = 0;
  };
  return { runFactoryPassWatched, inboxNow, invalidateInbox };
}
