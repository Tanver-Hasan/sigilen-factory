import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runCmd } from "./exec.mjs";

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
      for (const p of pipelines) {
        const key = `${p.repo}#${p.issueNumber}`;
        const quietMs = now() - Date.parse(p.updatedAt || p.startedAt || "");
        if (!ACTIVE_PHASES.has(p.phase) || !(quietMs > stuckMinutes * 60_000)) {
          stuckAlerted.delete(key);
          continue;
        }
        stuck.push({ repo: p.repo, issue: p.issueNumber, phase: p.phase, quietMinutes: Math.round(quietMs / 60_000) });
        if (!stuckAlerted.has(key)) {
          stuckAlerted.add(key);
          raise("stuck_pipeline", `Pipeline #${p.issueNumber} looks stuck`, `No activity for ${Math.round(quietMs / 60_000)} minutes in ${p.phase}.`);
        }
      }
      return stuck;
    },
    status() {
      return { idlePasses, alerts: [...recent].reverse(), errors: [...errors.values()].filter((e) => e.count > 1).slice(-10) };
    },
  };
}

/** Start-up self-test: GitHub access, the queue query, git access to the repo, and each configured CLI. */
/** @param {{ repoConfig: any, queuedLabel?: string, clis?: string[], run?: Function, fetchQueue?: Function | null }} params */
export async function runSelfTest({ repoConfig, queuedLabel, clis = [], run = runCmd, fetchQueue = null }) {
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
  await check("github", () => ok("gh", ["api", "user", "--jq", ".login"]));
  if (fetchQueue) await check("queue", async () => `${(await fetchQueue(repoConfig.owner, repoConfig.name, queuedLabel)).length} queued`);
  await check("git", () => ok("git", ["ls-remote", "--heads", `https://github.com/${repoConfig.owner}/${repoConfig.name}.git`, repoConfig.defaultBranch || "main"]));
  for (const cli of clis) await check(`cli:${cli}`, () => ok(cli, ["--version"]));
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
  const gh = await run("gh", ["api", "-i", "user"], { timeoutMs: 30_000 }).catch(() => ({ code: 1, stdout: "" }));
  if (gh.code !== 0) warnings.push({ name: "github", detail: "GitHub CLI is not signed in or the token was rejected" });
  else {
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

/** Everything that needs the owner, in one list (Mission Control "Needs you" and the daily digest). */
/** @param {{ items?: any[], rulesPending?: number, coordinator?: any, credentials?: any, watchdog?: any, selfTest?: any }} params */
export function buildInbox({ items = [], rulesPending = 0, coordinator = null, credentials = null, watchdog = null, selfTest = null }) {
  const entries = [];
  for (const it of items) {
    if (it.stage === "needs_owner_approval") entries.push({ kind: "decision", issue: it.issueNumber, pr: it.prNumber ?? null, title: it.title || "", detail: it.reason || "Waiting for your decision" });
    else if (it.stage === "blocked") entries.push({ kind: "blocked", issue: it.issueNumber, pr: it.prNumber ?? null, title: it.title || "", detail: it.reason || "Blocked" });
  }
  if (rulesPending > 0) entries.push({ kind: "rules", detail: `${rulesPending} learned rule(s) waiting for approval` });
  if (coordinator?.needDecision > 0) entries.push({ kind: "coordinator", detail: `${coordinator.needDecision} queued issue(s) need a product decision` });
  for (const w of credentials?.warnings || []) entries.push({ kind: "credentials", detail: `${w.name}: ${w.detail}` });
  for (const a of (watchdog?.alerts || []).slice(0, 5)) entries.push({ kind: "watchdog", detail: `${a.title}: ${a.detail}`, at: a.at });
  for (const c of (selfTest?.checks || []).filter((x) => !x.ok)) entries.push({ kind: "self_test", detail: `${c.name}: ${c.detail}` });
  return { total: entries.length, entries };
}

export function digestText(inbox) {
  if (!inbox.total) return "Nothing needs you today.";
  const lines = inbox.entries.slice(0, 20).map((e) => `- ${e.issue ? `#${e.issue}${e.pr ? ` (PR #${e.pr})` : ""} ` : ""}${e.kind}: ${String(e.detail).replace(/\s+/g, " ").slice(0, 160)}`);
  return `${inbox.total} item(s) need you:\n${lines.join("\n")}`;
}
