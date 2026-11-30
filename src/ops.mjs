import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runCmd } from "./exec.mjs";
import { gitAuthArgs } from "./worktree.mjs";

const ACTIVE_PHASES = new Set(["implementing", "gate_a", "bugbot", "gate_b", "creating_pr"]);

/**
 * Watchdog: notices when the factory stops making progress (work is queued but passes claim nothing and
 * are not waiting on the open-PR limit), when the same error keeps repeating, and when a pipeline in an
 * active step goes quiet. Alerts once per condition until it clears.
 */
/** @param {{ alert?: (a: any) => any, now?: () => number, noProgressPasses?: number, repeatThreshold?: number, stuckMinutes?: number }} [opts] */
export function createWatchdog({ alert = async () => {}, now = () => Date.now(), noProgressPasses = 6, repeatThreshold = 3, stuckMinutes = 30 } = {}) {
  const errors = new Map();
  const stuckAlerted = new Set();
  const stuckNow = new Map();
  const recent = [];
  let idlePasses = 0;
  let noProgressAlerted = false;
  const raise = (kind, title, detail) => {
    recent.push({ kind, title, detail, at: new Date(now()).toISOString() });
    if (recent.length > 30) recent.shift();
    return alert({ event: `watchdog_${kind}`, title, detail, severity: "error" }).catch?.(() => {});
  };
  return {
    recordPass(out = {}, { queued = 0 } = {}) {
      const claimed = (out.results || []).length;
      if (queued > 0 && claimed === 0 && !out.waitingOnOpenPrs) idlePasses++;
      else {
        idlePasses = 0;
        noProgressAlerted = false;
      }
      if (idlePasses >= noProgressPasses && !noProgressAlerted) {
        noProgressAlerted = true;
        raise("no_progress", "Factory is not making progress", `${queued} issue(s) are queued but the last ${idlePasses} passes claimed nothing.`);
      }
    },
    recordError(event, err) {
      const message = String(err instanceof Error ? err.message : err).slice(0, 200);
      const key = `${event}:${message}`;
      const e = errors.get(key) || { event, message, count: 0, alerted: false };
      e.count++;
      e.lastAt = new Date(now()).toISOString();
      errors.set(key, e);
      if (e.count >= repeatThreshold && !e.alerted) {
        e.alerted = true;
        raise("repeated_error", `Repeated factory error: ${event}`, `${message} (${e.count} times)`);
      }
    },
    checkPipelines(pipelines = []) {
      const stuck = [];
      const seenKeys = new Set(pipelines.map((p) => `${p.repo}#${p.issueNumber}`));
      for (const key of [...stuckNow.keys()]) if (!seenKeys.has(key)) stuckNow.delete(key);
      for (const p of pipelines) {
        const key = `${p.repo}#${p.issueNumber}`;
        const quietMs = now() - Date.parse(p.updatedAt || p.startedAt || "");
        if (!ACTIVE_PHASES.has(p.phase) || !(quietMs > stuckMinutes * 60_000)) {
          stuckAlerted.delete(key);
          stuckNow.delete(key);
          continue;
        }
        stuckNow.set(key, { title: `Pipeline #${p.issueNumber} looks stuck`, detail: `No activity for ${Math.round(quietMs / 60_000)} minutes in ${p.phase}.` });
        stuck.push({ repo: p.repo, issue: p.issueNumber, phase: p.phase, quietMinutes: Math.round(quietMs / 60_000) });
        if (!stuckAlerted.has(key)) {
          stuckAlerted.add(key);
          raise("stuck_pipeline", `Pipeline #${p.issueNumber} looks stuck`, `No activity for ${Math.round(quietMs / 60_000)} minutes in ${p.phase}.`);
        }
      }
      return stuck;
    },
    status() {
      const sixHoursAgo = now() - 6 * 3_600_000;
      const active = [
        ...(noProgressAlerted ? [{ title: "Factory is not making progress", detail: `${idlePasses} passes in a row claimed nothing while work is queued.` }] : []),
        ...[...errors.values()].filter((e) => e.alerted && Date.parse(e.lastAt) >= sixHoursAgo).map((e) => ({ title: `Repeated factory error: ${e.event}`, detail: `${e.message} (${e.count} times)` })),
        ...stuckNow.values(),
      ];
      return { idlePasses, active, alerts: [...recent].reverse(), errors: [...errors.values()].filter((e) => e.count > 1).slice(-10) };
    },
  };
}

/** Start-up self-test: GitHub access, the queue query, git access to the repo, and each configured CLI. */
/** @param {{ repoConfig: any, queuedLabel?: string, clis?: string[], run?: Function, fetchQueue?: Function | null, workerImage?: string | null, imageClis?: string[] }} params */
export async function runSelfTest({ repoConfig, queuedLabel, clis = [], run = runCmd, fetchQueue = null, workerImage = null, imageClis = [] }) {
  /** @type {Array<{ name: string, ok: boolean, detail: string, warn?: boolean }>} */
  const checks = [];
  const check = async (name, fn) => {
    try {
      const detail = await fn();
      checks.push({ name, ok: true, detail: String(detail || "ok").slice(0, 160) });
    } catch (err) {
      checks.push({ name, ok: false, detail: String(err instanceof Error ? err.message : err).slice(0, 240) });
    }
  };
  const ok = async (cmd, args) => {
    const res = await run(cmd, args, { timeoutMs: 30_000 });
    if (res.code !== 0) throw new Error((res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 240));
    return (res.stdout || "").trim().split("\n")[0];
  };
  // Egress allowlist: workers can reach any host when it is off (prompt injection could exfiltrate code). A warning,
  // not a failure, so health stays green; it shows in Needs you.
  // Off-machine backups: missing, unencrypted, or never proven restorable.
  for (const w of offsiteBackupWarnings()) checks.push({ name: "offsite-backup", ok: true, warn: true, detail: w });
  if (process.env.FACTORY_EXECUTION_MODE === "docker" && !process.env.FACTORY_EGRESS_PROXY) {
    checks.push({ name: "egress", ok: true, warn: true, detail: "Egress allow-list is off: agent containers can reach any host. Set FACTORY_WORKER_NETWORK=factory-egress and FACTORY_EGRESS_PROXY=http://egress-proxy:8888 in .env." });
  }
  await check("github", () => ok("gh", ["api", `repos/${repoConfig.owner}/${repoConfig.name}`, "--jq", ".full_name"]));
  if (fetchQueue) await check("queue", async () => `${(await fetchQueue(repoConfig.owner, repoConfig.name, queuedLabel)).length} queued`);
  // Same credentials as the pipelines (gh's credential helper): a private repo otherwise prompts for a username and fails.
  await check("git", () => ok("git", [...gitAuthArgs(), "ls-remote", "--heads", `https://github.com/${repoConfig.owner}/${repoConfig.name}.git`, repoConfig.defaultBranch || "main"]));
  for (const cli of clis) await check(`cli:${cli}`, () => ok(cli, ["--version"]));
  // Docker mode: the agents run inside the worker image, so check the CLIs there.
  if (workerImage && imageClis.length) {
    await check("worker-image", async () => {
      const res = await run("docker", ["run", "--rm", "--entrypoint", "sh", workerImage, "-c", imageClis.map((b) => `if command -v ${b} >/dev/null 2>&1; then echo "ver:${b}:$(${b} --version 2>/dev/null | head -n 1)"; else echo missing:${b}; fi`).join("; ")], { timeoutMs: 120_000 });
      if (res.code !== 0) throw new Error((res.stderr || `docker exit ${res.code}`).trim().slice(0, 200));
      const missing = [...String(res.stdout || "").matchAll(/missing:(\S+)/g)].map((m) => m[1]);
      if (missing.length) throw new Error(`missing in ${workerImage}: ${missing.join(", ")}`);
      const versions = [...String(res.stdout || "").matchAll(/ver:(\S+):(.*)/g)].map((m) => `${m[1]} ${m[2].trim()}`);
      return versions.length ? versions.join("; ") : `${imageClis.join(", ")} present`;
    });
  }
  return { at: new Date().toISOString(), ok: checks.every((c) => c.ok), checks };
}

/** Daily snapshot of the factory's state: SQLite via VACUUM INTO (consistent while open) plus JSON files. */
export function backupState(stateDir, { keep = 14, today = new Date().toISOString().slice(0, 10) } = {}) {
  const root = path.join(stateDir, "backups");
  const dest = path.join(root, today);
  fs.mkdirSync(dest, { recursive: true });
  const saved = [];
  for (const f of fs.readdirSync(stateDir)) {
    const src = path.join(stateDir, f);
    if (!fs.statSync(src).isFile()) continue;
    if (/\.db$/.test(f)) {
      const out = path.join(dest, f);
      fs.rmSync(out, { force: true });
      const db = new DatabaseSync(src);
      try {
        db.exec(`VACUUM INTO '${out.replaceAll("'", "''")}'`);
      } finally {
        db.close();
      }
      saved.push(f);
    } else if (/\.json$/.test(f)) {
      fs.copyFileSync(src, path.join(dest, f));
      saved.push(f);
    }
  }
  const days = fs.readdirSync(root).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  for (const old of days.slice(0, Math.max(0, days.length - keep))) fs.rmSync(path.join(root, old), { recursive: true, force: true });
  return { dir: dest, saved };
}

/** Login and token expiry: GitHub token expiry header, Cloudflare token status/expiry. Warns 7 days ahead. */
/** @param {{ run?: Function, fetchImpl?: Function, env?: Record<string, string | undefined>, now?: number, warnDays?: number }} [opts] */
export async function checkCredentials({ run = runCmd, fetchImpl = fetch, env = process.env, now = Date.now(), warnDays = 7 } = {}) {
  const warnings = [];
  const soon = (iso) => Number.isFinite(Date.parse(iso)) && Date.parse(iso) - now < warnDays * 86_400_000;
  if (env.FACTORY_IDENTITY_ERROR) {
    warnings.push({ name: "github-app", detail: `GitHub App identity is not working (${String(env.FACTORY_IDENTITY_ERROR).slice(0, 160)}). Install the app on ${env.FACTORY_GITHUB_APP_REPO || "the repository"} (app settings, Install App); the factory uses GH_TOKEN meanwhile.` });
  }
  // A GitHub App token is renewed every 45 minutes by the factory: only check that it is accepted.
  const appIdentity = env.FACTORY_IDENTITY === "app";
  const gh = await run("gh", appIdentity ? ["api", "-i", "rate_limit"] : ["api", "-i", "user"], { timeoutMs: 30_000 }).catch(() => ({ code: 1, stdout: "" }));
  if (gh.code !== 0) warnings.push({ name: "github", detail: appIdentity ? "The GitHub App token was rejected (check the app's installation and permissions)" : "GitHub CLI is not signed in or the token was rejected" });
  else if (!appIdentity) {
    const exp = /github-authentication-token-expiration:\s*([^\r\n]+)/i.exec(gh.stdout || "")?.[1];
    if (exp && soon(exp)) warnings.push({ name: "github", detail: `GitHub token expires ${exp.trim()}` });
  }
  for (const [name, token] of [["cloudflare-analytics", env.FACTORY_CF_ANALYTICS_TOKEN], ["cloudflare", env.CLOUDFLARE_API_TOKEN]]) {
    if (!token) continue;
    try {
      const res = await fetchImpl("https://api.cloudflare.com/client/v4/user/tokens/verify", { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
      const json = await res.json();
      if (!json.success || json.result?.status !== "active") warnings.push({ name, detail: `Cloudflare token is ${json.result?.status || "invalid"}` });
      else if (json.result?.expires_on && soon(json.result.expires_on)) warnings.push({ name, detail: `Cloudflare token expires ${json.result.expires_on}` });
    } catch (err) {
      warnings.push({ name, detail: `Could not verify the Cloudflare token: ${String(err instanceof Error ? err.message : err).slice(0, 120)}` });
    }
  }
  return { at: new Date(now).toISOString(), warnings };
}

/** @param {any} item */
/** What the research agent concluded about a stopped issue, for the owner's screens (null when it has not looked yet). */
export function researchNote(item) {
  const u = item?.unblock;
  if (!u || !u.action) return null;
  return { action: String(u.action), rootCause: String(u.rootCause || "").slice(0, 900), question: String(u.question || "").slice(0, 400), recommendation: String(u.recommendation || "").slice(0, 500), at: u.at || null };
}

/** Everything that needs the owner, in one list (Mission Control "Needs you" and the daily digest). */
/** @param {{ papercuts?: any[], items?: any[], rulesPending?: number, coordinator?: any, credentials?: any, watchdog?: any, selfTest?: any, waitingIssues?: any[], readyToQueue?: any[], now?: number, parkedLabels?: string[], parkGroup?: Function | null }} params */
export function buildInbox({ papercuts = [], items = [], rulesPending = 0, coordinator = null, credentials = null, watchdog = null, selfTest = null, waitingIssues = [], readyToQueue = [], now = Date.now(), parkedLabels = [], parkGroup = null }) {
  const entries = [];
  const ageDays = (iso) => (Number.isFinite(Date.parse(iso || "")) ? Math.floor((now - Date.parse(iso)) / 86_400_000) : null);
  const tracked = new Set();
  const hidden = new Set(items.filter((it) => it.deferred || it.redesigning).map((it) => it.issueNumber));
  // Parked on purpose (e.g. SDK work for later): listed separately, not counted as waiting on you now.
  const labelsOf = new Map(waitingIssues.map((w) => [w.number, w.labels || []]));
  for (const it of items) if (it.labels && !labelsOf.has(it.issueNumber)) labelsOf.set(it.issueNumber, it.labels);
  const parkedGroups = {};
  for (const [n, labels] of labelsOf) {
    const by = parkedLabels.find((l) => labels.includes(l));
    if (!by || labels.includes("unparked") || hidden.has(n)) continue;
    const w = waitingIssues.find((x) => x.number === n) || items.find((x) => x.issueNumber === n) || {};
    const group = parkGroup ? parkGroup(labels) : by;
    (parkedGroups[group] ||= []).push({ issue: n, title: w.title || "", parkedBy: by });
    hidden.add(n);
  }
  for (const it of items) {
    if (hidden.has(it.issueNumber)) continue;
    const age = ageDays(it.updatedAt);
    const base = { issue: it.issueNumber, pr: it.prNumber ?? null, title: it.title || "", ageDays: age, stale: age !== null && age >= 7, research: researchNote(it) };
    if (it.stage === "needs_owner_approval") entries.push({ kind: "decision", ...base, detail: it.reason || "Waiting for your decision" });
    else if (it.stage === "blocked") entries.push({ kind: "blocked", ...base, detail: it.reason || "Blocked" });
    else continue;
    tracked.add(it.issueNumber);
  }
  for (const w of waitingIssues) {
    if (tracked.has(w.number) || hidden.has(w.number)) continue;
    const age = ageDays(w.updatedAt);
    entries.push({ kind: "decision", issue: w.number, pr: null, title: w.title || "", ageDays: age, stale: age !== null && age >= 7, detail: "Labelled needs-owner-approval on GitHub (no factory run yet)" });
  }
  // Oldest decisions first: they have waited longest.
  entries.sort((a, b) => (b.ageDays ?? -1) - (a.ageDays ?? -1));
  for (const r of readyToQueue) entries.push({ kind: "ready", issue: r.number, pr: null, title: r.title || "", detail: r.notes || "Ready to build on main (found by the coordinator)" });
  if (rulesPending > 0) entries.push({ kind: "rules", detail: `${rulesPending} learned rule(s) waiting for approval` });
  void coordinator; // questions the coordinator raised appear above as individual needs-owner-approval issues
  for (const w of credentials?.warnings || []) entries.push({ kind: "credentials", detail: `${w.name}: ${w.detail}` });
  for (const a of watchdog?.active || []) entries.push({ kind: "watchdog", detail: `${a.title}: ${a.detail}` });
  for (const c of (selfTest?.checks || []).filter((x) => !x.ok || x.warn)) entries.push({ kind: "self_test", detail: `${c.name}: ${c.detail}` });
  // Factory problems agents reported more than once (papercuts): fix the environment, not the issue.
  for (const p of papercuts.filter((g) => g.status === "open" && g.count >= 2).slice(0, 5)) {
    entries.push({ kind: "papercut", detail: `${p.kind.replaceAll("_", " ")} (${p.count}x, ${p.issues.length} issue(s)): ${p.detail}${p.suggestion ? ` · Suggested fix: ${p.suggestion}` : ""}`, papercutId: p.id });
  }
  const groups = Object.entries(parkedGroups).map(([name, list]) => ({ name, items: list.sort((a, b) => a.issue - b.issue) }));
  return { total: entries.length, entries, parked: { total: groups.reduce((n, g) => n + g.items.length, 0), groups } };
}

export function digestText(inbox) {
  if (!inbox.total) return "Nothing needs you today.";
  const stale = inbox.entries.filter((e) => e.stale).length;
  const lines = inbox.entries.slice(0, 20).map((e) => `- ${e.issue ? `#${e.issue}${e.pr ? ` (PR #${e.pr})` : ""} ` : ""}${e.kind}${e.stale ? ` (${e.ageDays} days)` : ""}: ${String(e.detail).replace(/\s+/g, " ").slice(0, 160)}`);
  return `${inbox.total} item(s) need you${stale ? ` (${stale} waiting 7+ days)` : ""}:\n${lines.join("\n")}`;
}

/** Weekly numbers for the digest: throughput, first-try success, lead time, and what blocks work now. */
/** @param {{ attempts?: any[], items?: any[], now?: number }} params */
export function weeklyReport({ attempts = [], items = [], now = Date.now() }) {
  const week = now - 7 * 86_400_000;
  const merged = attempts.filter((a) => Date.parse(a.mergedAt || "") >= week);
  const firstTry = merged.filter((a) => !(a.gateARetries > 0) && !(a.verdicts || []).slice(0, 1).some((v) => v.passed === false));
  const leads = merged
    .map((a) => (Date.parse(a.mergedAt) - Date.parse(a.startedAt || a.createdAt || a.claimedAt || "")) / 60_000)
    .filter((m) => Number.isFinite(m) && m >= 0)
    .sort((x, y) => x - y);
  const median = leads.length ? leads[Math.floor(leads.length / 2)] : null;
  const cause = blockCause;
  const blocked = items.filter((it) => it.stage === "blocked");
  const causes = {};
  for (const it of blocked) causes[cause(String(it.reason || ""))] = (causes[cause(String(it.reason || ""))] || 0) + 1;
  const top = Object.entries(causes).sort((x, y) => y[1] - x[1]).map(([k, n]) => `${k} ${n}`).join(", ");
  return {
    merged: merged.length,
    firstTryPct: merged.length ? Math.round((100 * firstTry.length) / merged.length) : null,
    medianLeadHours: median === null ? null : Math.round(median / 6) / 10,
    blocked: blocked.length,
    causes,
    text: `Last 7 days: ${merged.length} PR(s) merged${merged.length ? `, ${Math.round((100 * firstTry.length) / merged.length)}% on the first try` : ""}${median === null ? "" : `, median claim-to-merge ${Math.round(median / 6) / 10} h`}. Blocked now: ${blocked.length}${top ? ` (${top})` : ""}.`,
  };
}

/** Why an issue is blocked, in one of a few plain categories (filters on the Blocked screen, weekly report). */
export function blockCause(reason) {
  const r = String(reason || "");
  if (/stopped because|timed out|exit (?:124|143)|Every implementer CLI failed/i.test(r)) return "agent stopped";
  if (/\bCI\b|Verify \/ Checks|checks failing/.test(r)) return "CI";
  if (/review item|finding|Bugbot|Devin Review/i.test(r)) return "review findings";
  if (/Gate A|gate-integrity|change-size|research-owned/i.test(r)) return "Gate A";
  if (/Verifier|Gate B|criterion/i.test(r)) return "Gate B";
  if (/Infrastructure|not found|logged in|docker|rate-limited/i.test(r)) return "infrastructure";
  if (/conflict/i.test(r)) return "merge conflicts";
  return "other";
}

/** Blocked issues for the Blocked screen: tracked runs plus issues only labelled on GitHub, oldest first. */
/** @param {{ items?: any[], labelledIssues?: any[], now?: number, withResearch?: (item: any) => string | null }} params */
export function buildBlockedList({ items = [], labelledIssues = [], now = Date.now(), withResearch = () => null }) {
  const age = (iso) => (Number.isFinite(Date.parse(iso || "")) ? Math.floor((now - Date.parse(iso)) / 86_400_000) : null);
  const blocked = items.filter((it) => it.stage === "blocked" && !it.deferred);
  const tracked = new Set(blocked.map((it) => it.issueNumber));
  const entries = [
    ...blocked.map((it) => ({
      issue: it.issueNumber,
      title: it.title || "",
      pr: it.prNumber ?? null,
      prUrl: it.prUrl ?? null,
      reason: String(it.reason || "Blocked"),
      cause: blockCause(it.reason),
      rejections: it.fixRejections || [],
      escalated: Boolean(it.escalated),
      ageDays: age(it.updatedAt),
      tracked: true,
      research: researchNote(it),
      // "waiting" or "running": the research agent has it; the owner need not act yet.
      withResearch: withResearch(it),
    })),
    ...labelledIssues
      .filter((i) => !tracked.has(i.number))
      .map((i) => ({ issue: i.number, title: i.title || "", pr: null, prUrl: null, reason: "Labelled factory:blocked on GitHub (the factory has no record of the run).", cause: "other", rejections: [], escalated: false, ageDays: age(i.updatedAt), tracked: false })),
  ].sort((a, b) => (b.ageDays ?? -1) - (a.ageDays ?? -1));
  const causes = {};
  for (const e of entries) causes[e.cause] = (causes[e.cause] || 0) + 1;
  return { total: entries.length, causes, entries, withResearch: entries.filter((e) => e.withResearch).length };
}

const clip = (t, n) => String(t || "").replace(/<[^>]*>/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, n);

/** Everything the owner needs to decide on one issue: description, labels, recent comments, block reason, findings. */
/** @param {{ issue?: any, comments?: any[], item?: any, pr?: any }} params */
export function buildIssueContext({ issue = null, comments = [], item = {}, pr = null }) {
  const findings = (pr?.reviewThreads?.nodes || [])
    .filter((t) => !t.isResolved)
    .map((t) => ({ where: `${t.path || "?"}${t.line ? `:${t.line}` : ""}`, text: clip(t.comments?.nodes?.[0]?.body, 400) }));
  const ctx = {
    title: issue?.title || item?.title || "",
    labels: (issue?.labels || []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean),
    body: clip(issue?.body, 1800),
    comments: comments.slice(-3).map((c) => ({ author: c.author || "", at: c.createdAt || "", body: clip(c.body, 600) })),
    stage: item?.stage || null,
    reason: clip(item?.reason, 900),
    rejections: item?.fixRejections || [],
    pr: item?.prNumber ?? null,
    findings,
  };
  const md = [
    `**#${issue?.number ?? ""} ${ctx.title}**${ctx.labels.length ? ` (labels: ${ctx.labels.join(", ")})` : ""}`,
    ctx.stage ? `Factory status: ${String(ctx.stage).replaceAll("_", " ")}${ctx.reason ? ` — ${ctx.reason}` : ""}` : "",
    ctx.pr ? `PR: #${ctx.pr}` : "",
    ctx.rejections.length ? `Why the last fix attempts were not pushed:\n${ctx.rejections.map((r) => `- ${r}`).join("\n")}` : "",
    findings.length ? `Open review findings:\n${findings.map((f) => `- ${f.where}: ${f.text}`).join("\n")}` : "",
    ctx.comments.length ? `Latest comments:\n${ctx.comments.map((c) => `> (${c.at.slice(0, 10)}) ${c.body.replace(/\n/g, "\n> ")}`).join("\n\n")}` : "",
    `Description:\n${ctx.body || "(empty)"}`,
  ].filter(Boolean);
  return { ...ctx, markdown: md.join("\n\n") };
}

const RECOMMENDATIONS = new Set(["approve", "retry", "defer", "park", "close", "redesign", "discuss"]);

/** Normalise the suggestion model's answer for the UI. */
export function parseSuggestion(json) {
  const rec = String(json?.recommendation || "").toLowerCase().trim();
  return {
    summary: clip(json?.summary, 1200),
    recommendation: RECOMMENDATIONS.has(rec) ? rec : "discuss",
    reason: clip(json?.reason, 600),
    suggestedInstructions: clip(json?.suggested_instructions, 2500),
    questions: (Array.isArray(json?.questions) ? json.questions : []).map((q) => clip(q, 300)).filter(Boolean).slice(0, 5),
  };
}

/**
 * Copy a backup off the machine: every file goes to a private GitHub repo (FACTORY_BACKUP_REPO, owner/name) under
 * backups/<day>/, through a request file (no argument-size limits). Files over ~45 MB are skipped and reported.
 */
export async function uploadBackup({ dir, repo, run = runCmd, maxBytes = 45 * 1024 * 1024, passphrase = process.env.FACTORY_BACKUP_KEY || "" }) {
  const day = path.basename(dir);
  const uploaded = [];
  const skipped = [];
  // With FACTORY_BACKUP_KEY each file is encrypted before it leaves the machine (stored as <file>.enc).
  const { encryptBuffer } = passphrase ? await import("./offsite-backup.mjs") : { encryptBuffer: null };
  for (const f0 of fs.readdirSync(dir)) {
    const file = path.join(dir, f0);
    if (!fs.statSync(file).isFile() || fs.statSync(file).size > maxBytes) {
      skipped.push(f0);
      continue;
    }
    const f = encryptBuffer ? `${f0}.enc` : f0;
    const content = encryptBuffer ? encryptBuffer(fs.readFileSync(file), passphrase) : fs.readFileSync(file);
    const target = `repos/${repo}/contents/backups/${day}/${f}`;
    const existing = await run("gh", ["api", target, "--jq", ".sha"], { timeoutMs: 60_000 });
    const body = path.join(os.tmpdir(), `vf-backup-${process.pid}-${f}.json`);
    fs.writeFileSync(body, JSON.stringify({ message: `factory backup ${day} ${f}`, content: content.toString("base64"), ...(existing.code === 0 && existing.stdout.trim() ? { sha: existing.stdout.trim() } : {}) }));
    try {
      const res = await run("gh", ["api", "-X", "PUT", target, "--input", body], { timeoutMs: 300_000 });
      (res.code === 0 ? uploaded : skipped).push(f);
    } finally {
      fs.rmSync(body, { force: true });
    }
  }
  return { uploaded, skipped };
}

/** The newest local backup directory, or null. */
export function latestBackupDir(stateDir) {
  const root = path.join(stateDir, "backups");
  const days = fs.existsSync(root) ? fs.readdirSync(root).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort() : [];
  return days.length ? path.join(root, days.at(-1)) : null;
}

/** Restore check: each database in the backup opens and passes an integrity check; each JSON file parses. */
export function verifyBackup(dir) {
  const problems = [];
  if (!dir || !fs.existsSync(dir)) return { ok: false, problems: ["no backup found"] };
  for (const f of fs.readdirSync(dir)) {
    const file = path.join(dir, f);
    try {
      if (/\.db$/.test(f)) {
        const db = new DatabaseSync(file, { readOnly: true });
        try {
          const verdict = String(Object.values(db.prepare("PRAGMA integrity_check").get() || {})[0] || "");
          if (verdict !== "ok") problems.push(`${f}: ${verdict}`);
        } finally {
          db.close();
        }
      } else if (/\.json$/.test(f)) JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (err) {
      problems.push(`${f}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { ok: problems.length === 0, problems };
}

/** Free disk space (GB) where the factory keeps its state and worktrees; null if unknown. */
export function freeDiskGb(dir) {
  try {
    const s = fs.statfsSync(dir);
    return (s.bavail * s.bsize) / 1024 ** 3;
  } catch {
    return null;
  }
}

/** Settings sanity check for one repo: readable problems, empty when fine. */
export function validateRepoConfig(rc) {
  const problems = [];
  if (!rc?.owner || !rc?.name) problems.push("owner and name are required");
  if (rc?.requiredCiChecks !== undefined && !Array.isArray(rc.requiredCiChecks)) problems.push("requiredCiChecks must be a list");
  for (const g of rc?.generatedFiles || []) if (!g?.path || !(g?.command || g?.cmd)) problems.push(`generatedFiles entries need path and command (${JSON.stringify(g).slice(0, 80)})`);
  if (rc?.parking && !Array.isArray(rc.parking.labels)) problems.push("parking.labels must be a list");
  for (const p of rc?.postDeploy?.probes || []) {
    if (!/^https?:\/\//.test(String(p?.url || ""))) problems.push(`post-deploy probe "${p?.name || "?"}" needs an http(s) url`);
    if (p?.requests !== undefined && !(Number(p.requests) > 0)) problems.push(`post-deploy probe "${p?.name || "?"}" needs requests > 0`);
  }
  for (const s of rc?.monitor?.services || []) if (!s?.name || !(s?.url || s?.host)) problems.push(`monitor service needs a name and url (${JSON.stringify(s).slice(0, 80)})`);
  return problems;
}

/** CLI versions from a self-test (local `cli:*` checks or the worker-image check). */
export function cliVersions(selfTest) {
  const out = {};
  for (const c of selfTest?.checks || []) {
    if (!c.ok) continue;
    if (c.name.startsWith("cli:")) out[c.name.slice(4)] = c.detail;
    if (c.name === "worker-image") for (const part of String(c.detail).split("; ")) {
      const [cli, ...v] = part.split(" ");
      if (cli && v.length) out[cli] = v.join(" ");
    }
  }
  return out;
}

/**
 * Off-machine backup warnings for the self-test: none configured, uploaded unencrypted, or no successful restore drill
 * in 8 days (status written by offsite-backup.mjs to <state>/offsite-backup.json). Shown in Needs you.
 */
export function offsiteBackupWarnings({ env = process.env, now = Date.now(), stateDir = path.dirname(env.FACTORY_STATE_FILE || path.join(process.cwd(), "state", "state.json")) } = {}) {
  if (!env.FACTORY_BACKUP_REPO) return ["No off-machine backup: set FACTORY_BACKUP_REPO (a private repo) and FACTORY_BACKUP_KEY. State lives only on this machine."];
  const out = [];
  if (!env.FACTORY_BACKUP_KEY) out.push("Off-machine backups are uploaded unencrypted: set FACTORY_BACKUP_KEY (keep it off this machine).");
  let drill = null;
  try {
    drill = JSON.parse(fs.readFileSync(path.join(stateDir, "offsite-backup.json"), "utf8")).lastDrill || null;
  } catch {}
  if (drill && !drill.ok) out.push(`The last restore drill failed: ${(drill.problems || []).slice(0, 3).join("; ")}`);
  else if (!drill || now - Date.parse(drill.at) > 8 * 86_400_000) out.push("No successful restore drill in the last 8 days.");
  return out;
}
