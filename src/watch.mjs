// Watch recorder: every few minutes the factory writes one snapshot of itself to <state>/watch/watch-YYYY-MM-DD.jsonl,
// so a stretch of unattended running can be analysed afterwards from what actually happened instead of from memory.
// Plain code, no model. GET /api/watch/report?hours=5 turns the snapshots into an analysis.
//
// A snapshot holds: where every open issue is, what is running on which CLI, how many slots are used, which CLIs are
// usable, the research budget, warnings and errors since the last snapshot (by event), machine load and memory, and
// what each worker container is using.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DONE = new Set(["deployed", "completed", "closed", "deploy_skipped", "pr_closed", "merged", "monitoring_deploy"]);
// Work on an open pull request (review fixes, deploy watch) does not take one of the build slots.
const PR_PHASES = new Set(["pr_review", "pr_gate_b", "awaiting_deploy", "monitoring_deploy", "deployed"]);
const WAITING = new Set(["approved", "queued", "paused_rate_limit", "waiting_dependency", "blocked", "needs_owner_approval", "deploy_failed"]);
const HOUR = 3_600_000;
const round = (x, d = 1) => Math.round(x * 10 ** d) / 10 ** d;
const avg = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);
const countBy = (xs, f) => xs.reduce((m, x) => ((m[f(x)] = (m[f(x)] || 0) + 1), m), {});

export const watchDir = (stateFile) => path.join(path.dirname(stateFile), "watch");
const fileFor = (stateFile, day) => path.join(watchDir(stateFile), `watch-${day}.jsonl`);

/**
 * Build one snapshot from what the caller hands in (so it can be tested without a running factory).
 * @param {{ now?: number, bootId?: string, items?: any[], pipelines?: any[], slots?: number, drivers?: Record<string, any>,
 *   research?: any, logs?: any[], containers?: any[], system?: any, attempts?: any[] }} input
 */
export function buildSnapshot({ now = Date.now(), bootId = "", items = [], pipelines = [], slots = 0, drivers = {}, research = null, logs = [], containers = [], system = null, attempts = [] }) {
  const open = items.filter((it) => !DONE.has(it.stage) || it.stage === "merged" || it.stage === "monitoring_deploy");
  const byLevel = (level) => countBy(logs.filter((l) => l.level === level), (l) => String(l.event || "unknown"));
  return {
    at: new Date(now).toISOString(),
    bootId,
    stages: countBy(items, (it) => String(it.stage || "unknown")),
    issues: open.map((it) => ({ n: it.issueNumber, stage: it.stage, updatedAt: it.updatedAt || null, lines: it.linesChanged || 0, pr: it.prNumber || null })),
    running: pipelines.map((p) => ({ n: p.issueNumber, phase: p.phase || null, driver: p.activeDriver || p.driver || null, step: String(p.currentStep || "").slice(0, 120) })),
    slots: { max: slots, used: pipelines.filter((p) => !PR_PHASES.has(String(p.phase || ""))).length },
    drivers: Object.fromEntries(Object.entries(drivers).map(([name, h]) => [name, { status: h?.status || "unknown", until: h?.cooldownUntil || null }])),
    research: research ? { total: research.total || 0, byKind: research.byKind || {}, limit: research.limit ?? null } : null,
    attempts: countBy(attempts, (a) => String(a.outcome || "unknown")),
    logs: { errors: byLevel("error"), warns: byLevel("warn") },
    system: system || { load1: round(os.loadavg()[0], 2), cpus: os.cpus().length, memTotalGb: round(os.totalmem() / 2 ** 30), memFreeGb: round(os.freemem() / 2 ** 30) },
    containers: containers.slice(0, 20),
  };
}

/** Parse `docker stats --no-stream --format '{{json .}}'` output into `[{ name, cpuPct, memMb }]`. */
export function parseDockerStats(text = "") {
  const out = [];
  for (const line of String(text).split("\n")) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line);
      const m = /([\d.]+)\s*([KMG]i?B)/i.exec(String(j.MemUsage || ""));
      const unit = m ? m[2].toUpperCase()[0] : "M";
      const memMb = m ? Number(m[1]) * (unit === "G" ? 1024 : unit === "K" ? 1 / 1024 : 1) : 0;
      out.push({ name: String(j.Name || ""), cpuPct: Number(String(j.CPUPerc || "0").replace("%", "")) || 0, memMb: Math.round(memMb) });
    } catch {
      // not a stats line
    }
  }
  return out;
}

export function appendSnapshot(stateFile, snapshot) {
  if (!stateFile) return;
  fs.mkdirSync(watchDir(stateFile), { recursive: true });
  fs.appendFileSync(fileFor(stateFile, String(snapshot.at).slice(0, 10)), `${JSON.stringify(snapshot)}\n`);
}

/** Snapshots from the last `hours`, oldest first. */
export function readSnapshots(stateFile, { hours = 5, now = Date.now() } = {}) {
  if (!stateFile) return [];
  const since = now - hours * HOUR;
  const out = [];
  const days = Math.ceil(hours / 24) + 1;
  for (let d = days; d >= 0; d--) {
    const day = new Date(now - d * 86_400_000).toISOString().slice(0, 10);
    let text = "";
    try {
      text = fs.readFileSync(fileFor(stateFile, day), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        const s = JSON.parse(line);
        const t = Date.parse(s.at);
        if (t >= since && t <= now) out.push(s);
      } catch {
        // a line cut off by a crash
      }
    }
  }
  return out;
}

/** Remove snapshot files older than `keepDays`. */
export function pruneSnapshots(stateFile, keepDays = 14, now = Date.now()) {
  try {
    for (const f of fs.readdirSync(watchDir(stateFile))) {
      const m = /^watch-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
      if (m && now - Date.parse(m[1]) > keepDays * 86_400_000) fs.rmSync(path.join(watchDir(stateFile), f), { force: true });
    }
  } catch {
    // nothing recorded yet
  }
}

/**
 * Turn a run of snapshots into an analysis: what moved, what did not, how full the slots were, which CLIs were
 * usable, what went wrong and what the machine was doing.
 * @param {any[]} snapshots oldest first
 */
export function analyzeWatch(snapshots = []) {
  if (snapshots.length === 0) return { snapshots: 0, findings: ["No snapshots were recorded in this window."] };
  const first = snapshots[0];
  const last = snapshots.at(-1);
  const hours = round((Date.parse(last.at) - Date.parse(first.at)) / HOUR, 2);
  const boots = [...new Set(snapshots.map((s) => s.bootId).filter(Boolean))];

  // What each issue did across the window.
  const seen = new Map();
  for (const s of snapshots) {
    for (const it of s.issues || []) {
      const rec = seen.get(it.n) || { n: it.n, first: it.stage, path: [it.stage], lines0: it.lines, updated0: it.updatedAt };
      if (rec.path.at(-1) !== it.stage) rec.path.push(it.stage);
      rec.last = it.stage;
      rec.lines1 = it.lines;
      rec.updated1 = it.updatedAt;
      rec.lastSeen = s.at;
      seen.set(it.n, rec);
    }
  }
  const lastOpen = new Set((last.issues || []).map((it) => it.n));
  const issues = [...seen.values()];
  // An issue that was open and is no longer listed reached a finished stage.
  const finished = issues.filter((r) => !lastOpen.has(r.n)).map((r) => r.n);
  const moved = issues.filter((r) => r.path.length > 1 && lastOpen.has(r.n)).map((r) => ({ issue: r.n, path: r.path.join(" -> ") }));
  const newlyBlocked = issues.filter((r) => r.first !== "blocked" && r.last === "blocked" && lastOpen.has(r.n)).map((r) => r.n);
  const unblocked = issues.filter((r) => r.first === "blocked" && r.last !== "blocked").map((r) => r.n);
  const stuck = issues
    .filter((r) => lastOpen.has(r.n) && r.path.length === 1 && r.updated0 === r.updated1 && !WAITING.has(r.last))
    .map((r) => ({ issue: r.n, stage: r.last }));
  const waitingWholeTime = issues.filter((r) => lastOpen.has(r.n) && r.path.length === 1 && WAITING.has(r.last)).map((r) => ({ issue: r.n, stage: r.last }));

  // Slots and what ran.
  // Counted from what was running, so snapshots written before pull-request work was left out read correctly too.
  const used = snapshots.map((s) => (Array.isArray(s.running) ? s.running.filter((r) => !PR_PHASES.has(String(r.phase || ""))).length : s.slots?.used || 0));
  const max = Math.max(1, ...snapshots.map((s) => s.slots?.max || 0));
  const idleSnapshots = used.filter((u) => u === 0).length;
  const byDriver = {};
  for (const s of snapshots) for (const r of s.running || []) if (r.driver) byDriver[r.driver] = (byDriver[r.driver] || 0) + 1;

  // Which CLIs were usable, as a share of the window.
  const driverNames = [...new Set(snapshots.flatMap((s) => Object.keys(s.drivers || {})))];
  const availability = Object.fromEntries(
    driverNames.map((name) => {
      const states = snapshots.map((s) => s.drivers?.[name]?.status).filter(Boolean);
      return [name, { usablePct: states.length ? Math.round((100 * states.filter((x) => x === "healthy" || x === "ready").length) / states.length) : 0, lastStatus: states.at(-1) || "unknown" }];
    })
  );

  // Warnings and errors over the window.
  const sum = (key) => {
    const total = {};
    for (const s of snapshots) for (const [event, n] of Object.entries(s.logs?.[key] || {})) total[event] = (total[event] || 0) + n;
    return Object.entries(total).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([event, n]) => ({ event, count: n }));
  };
  const errors = sum("errors");
  const warns = sum("warns");

  // The machine.
  const loads = snapshots.map((s) => s.system?.load1 || 0);
  const free = snapshots.map((s) => s.system?.memFreeGb).filter((x) => Number.isFinite(x));
  const workerMem = snapshots.flatMap((s) => (s.containers || []).filter((c) => /^vf-(worker|agent)-/.test(c.name)).map((c) => c.memMb));
  const workerCpu = snapshots.flatMap((s) => (s.containers || []).filter((c) => /^vf-(worker|agent)-/.test(c.name)).map((c) => c.cpuPct));
  const cpus = last.system?.cpus || 0;

  const researchUsed = (last.research?.total || 0) - (first.research?.total || 0);
  const attempts = Object.fromEntries(
    [...new Set([...Object.keys(first.attempts || {}), ...Object.keys(last.attempts || {})])].map((k) => [k, (last.attempts?.[k] || 0) - (first.attempts?.[k] || 0)]).filter(([, d]) => d !== 0)
  );

  const findings = [];
  findings.push(`${finished.length} issue(s) finished, ${moved.length} moved between stages, ${newlyBlocked.length} newly blocked, ${unblocked.length} unblocked in ${hours} h.`);
  if (boots.length > 1) findings.push(`The factory restarted ${boots.length - 1} time(s) in the window.`);
  const utilisation = Math.round((100 * avg(used)) / max);
  findings.push(`Slots were ${utilisation}% used on average (${max} slots); nothing was running in ${idleSnapshots} of ${snapshots.length} snapshots.`);
  const usable = Object.entries(availability).filter(([, a]) => a.usablePct >= 50).map(([n]) => n);
  findings.push(`CLIs usable for at least half the window: ${usable.length ? usable.join(", ") : "none"} (${driverNames.length} configured).`);
  if (stuck.length) findings.push(`${stuck.length} issue(s) sat in a working stage with no change at all: ${stuck.map((s) => `#${s.issue} (${s.stage})`).join(", ")}.`);
  if (waitingWholeTime.length) findings.push(`${waitingWholeTime.length} issue(s) waited the whole window without moving: ${waitingWholeTime.slice(0, 12).map((s) => `#${s.issue} (${s.stage})`).join(", ")}.`);
  if (errors.length) findings.push(`Most frequent error: ${errors[0].event} (${errors[0].count} times).`);
  if (cpus && Math.max(...loads) > cpus) findings.push(`Load peaked at ${round(Math.max(...loads))} on ${cpus} processors: the machine was saturated at times.`);
  if (free.length && Math.min(...free) < 2) findings.push(`Free memory dropped to ${round(Math.min(...free))} GB: memory was tight.`);
  if (utilisation < 50 && usable.length <= 1) findings.push("Slots stood empty while at most one CLI was usable: model quota, not the machine, limited throughput.");

  return {
    window: { from: first.at, to: last.at, hours, snapshots: snapshots.length, restarts: Math.max(0, boots.length - 1) },
    flow: { finished, moved, newlyBlocked, unblocked, stuck, waitingWholeTime, attempts },
    stagesAtStart: first.stages,
    stagesAtEnd: last.stages,
    slots: { max, averageUsed: round(avg(used), 2), utilisationPct: utilisation, idleSnapshots, snapshotsByCli: byDriver },
    clis: availability,
    research: { runsUsed: researchUsed, byKindAtEnd: last.research?.byKind || {}, limit: last.research?.limit ?? null },
    errors,
    warns,
    machine: { processors: cpus, loadAvg: round(avg(loads), 2), loadPeak: round(Math.max(...loads), 2), memFreeMinGb: free.length ? round(Math.min(...free)) : null, memTotalGb: last.system?.memTotalGb ?? null, workerMemPeakMb: workerMem.length ? Math.max(...workerMem) : null, workerCpuPeakPct: workerCpu.length ? round(Math.max(...workerCpu)) : null },
    findings,
  };
}
