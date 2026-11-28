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
import { SWITCHES, isOn, readSwitches, setSwitch } from "./switches.mjs";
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
  new Cron(process.env.FACTORY_BACKUP_SCHEDULE || "15 2 * * *", { protect: true }, () => {
    try {
      getSharedStateStore().pruneEvents?.(90);
      const res = backupState(path.dirname(loadConfig().runtime.stateFile), { keep: Number(process.env.FACTORY_BACKUP_KEEP) || 14 });
      logger.info("state_backup_done", res);
      if (process.env.FACTORY_BACKUP_REPO) {
        void uploadBackup({ dir: res.dir, repo: process.env.FACTORY_BACKUP_REPO })
          .then((up) => {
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
  // Every 10 minutes: compare factory labels and records with GitHub and fix safe contradictions.
  let lastReconcile: { at: string; fixed: Array<{ issue: number; why: string }> } | null = null;
  new Cron(process.env.FACTORY_RECONCILE_SCHEDULE || "*/10 * * * *", { protect: true }, async () => {
    try {
      const config = loadConfig();
      if (!isOn(config.runtime.stateFile, "reconcile")) return;
      const repoConfig = getRepoConfig(config, getFocusTarget().repo);
      const openIssues = await fetchOpenIssues(repoConfig.owner, repoConfig.name, 500);
      lastReconcile = await reconcileAll({ config, repoConfig, state: getSharedStateStore(), openIssues, livePipelines: getLiveAgentsSnapshot().pipelines || [], editLabels: editIssueLabels, logger });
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
  app.get("/api/inbox", async (c) => {
    await refreshWaiting();
    return c.json(inboxNow());
  });
  // Bulk actions from "Needs you": approve, defer, close, or queue several issues at once.
  app.post("/api/inbox/bulk", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { repo?: string; issues?: number[]; action?: string; comment?: string };
    const note = String(body.comment || "").trim();
    const config = loadConfig();
    const repoKey = body.repo?.split("/").pop() || getFocusTarget().repo || "VerifyX";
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
    return c.json({ repo: repoFull, ...buildBlockedList({ items, labelledIssues: blockedCache.repo === repoFull ? blockedCache.issues : [] }) });
  });

  // Per-issue decision help for "Needs you": the full context (no model), and a quick AI summary + suggestion.
  async function issueContextFor(issueNumber: number) {
    const config = loadConfig();
    const repoConfig = getRepoConfig(config, getFocusTarget().repo);
    const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
    const item: Record<string, any> = getSharedStateStore().getItem(repoFull, issueNumber) || {};
    const [issue, comments, pr] = await Promise.all([
      fetchSingleIssue(repoConfig.owner, repoConfig.name, issueNumber).catch(() => null),
      fetchIssueComments(repoConfig.owner, repoConfig.name, issueNumber, 6).catch(() => []),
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
  app.post("/api/inbox/:issue/suggest", async (c) => {
    const n = Number.parseInt(c.req.param("issue"), 10);
    if (!Number.isFinite(n)) return c.json({ error: "Invalid issue number" }, 400);
    const body = (await c.req.json().catch(() => ({}))) as { refresh?: boolean };
    const { config, repoConfig, repoFull, ctx } = await issueContextFor(n);
    const key = `${repoFull}#${n}`;
    const cached = suggestions.get(key);
    if (cached && !body.refresh && Date.now() - cached.at < 30 * 60_000) return c.json({ ...cached.data, cached: true });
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
      return c.json({ error: `${res.rateLimited ? "No CLI could take the request" : "The suggestion run failed"} (${why}). Try again, or re-check the CLIs in Subscriptions.` }, 503);
    }
    const data = parseSuggestion(extractFinalJson(res.stdout));
    suggestions.set(key, { at: Date.now(), data });
    return c.json(data);
  });

  /** An owner action changed what waits for them: re-read GitHub on the next inbox / Blocked load. */
  const invalidateInbox = () => {
    waitingCache.at = 0;
    blockedCache.at = 0;
  };
  return { runFactoryPassWatched, inboxNow, invalidateInbox };
}
