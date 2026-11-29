// Where each pipeline's time went. Built from two records the factory already keeps: the issue's event log (every
// stage change) and the persisted log (every agent run and every Gate A check, with its duration). Time when the
// factory itself was not running (the machine off, a restart) is taken out and shown as its own line, so a pull
// request that "waited 18 hours" while the computer was off is not read as a slow pipeline.

import fs from "node:fs";
import path from "node:path";

/** What kind of time a stage is, and who or what it waits for. */
export const STAGE_KIND = {
  implementing: "building",
  gate_a: "building",
  gate_a_passed: "building",
  gate_b: "building",
  gate_b_rework: "building",
  creating_pr: "building",
  pr_open: "pull request",
  ready_for_review: "pull request",
  merged: "deploy",
  monitoring_deploy: "deploy",
  queued: "waiting for a slot",
  approved: "waiting for a slot",
  new: "waiting for a slot",
  paused_rate_limit: "waiting for agent quota",
  waiting_dependency: "waiting for other work",
  blocked: "blocked",
  needs_owner_approval: "waiting for you",
  deploy_failed: "blocked",
};
const FINISHED = new Set(["deployed", "completed", "deploy_skipped", "deploy_unverified", "closed"]);
const round = (ms) => Math.round(ms / 60_000);

/**
 * Stretches with no log line at all: the factory was not running. The factory logs something at least every minute
 * while it is up (PR polls, the cron), so a silence longer than `gapMs` is downtime.
 * @param {number[]} times log timestamps in ms, ascending
 * @returns {Array<{ from: number, to: number }>}
 */
export function downtimeWindows(times, gapMs = 10 * 60_000) {
  const out = [];
  for (let i = 1; i < times.length; i++) if (times[i] - times[i - 1] > gapMs) out.push({ from: times[i - 1], to: times[i] });
  return out;
}

/** How much of [from, to) falls inside the downtime windows. */
export function overlap(from, to, windows) {
  let ms = 0;
  for (const w of windows) ms += Math.max(0, Math.min(to, w.to) - Math.max(from, w.from));
  return ms;
}

/**
 * One pipeline's time, by stage and by activity.
 * @param {{ issue: number, title?: string, stage?: string, events?: any[], logs?: any[], windows?: Array<{ from: number, to: number }>, since?: number, now?: number }} input
 *   `events`: the issue's event log, any order. `logs`: its persisted log records, any order.
 */
export function issueTime({ issue, title = "", stage = "", events = [], logs = [], windows = [], since = 0, now = Date.now() }) {
  const stageEvents = events.filter((e) => e.type === "stage" && e.data?.to).sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const kinds = {};
  const stages = {};
  let down = 0;
  const add = (name, from, to) => {
    const a = Math.max(from, since);
    if (!(to > a) || FINISHED.has(name)) return;
    const off = overlap(a, to, windows);
    down += off;
    const up = to - a - off;
    stages[name] = (stages[name] || 0) + up;
    const kind = STAGE_KIND[name] || "other";
    kinds[kind] = (kinds[kind] || 0) + up;
  };
  for (let i = 0; i < stageEvents.length; i++) {
    const e = stageEvents[i];
    const from = Date.parse(e.at);
    const to = i + 1 < stageEvents.length ? Date.parse(stageEvents[i + 1].at) : now;
    if (i === 0 && e.data.from && e.data.from !== "new") {
      // Time before the first recorded change belongs to the stage it left; without a start it is not counted.
    }
    add(String(e.data.to), from, to);
  }

  const agents = {};
  const checks = {};
  const counts = { claims: 0, gateAFixers: 0, reviewRejections: 0, interrupted: 0, turnCapContinues: 0, agentFailures: 0, rebuilds: 0 };
  // Agent runs that started and never reported a result (failed, cut off by a restart, or replaced by another start):
  // their time is real agent time that produced nothing. Only a completed run logs its duration, so these are timed
  // from their start to whatever ended them, capped at four hours, with downtime taken out.
  // Reviewers run several at once on one issue (the security ensemble), so their starts are queued and matched to
  // results in order; an implementer or fixer runs one at a time, so a new start means the earlier run is gone.
  const open = new Map();
  const SERIAL = new Set(["implementer", "fixer"]);
  let lostMs = 0;
  let lostRuns = 0;
  const lostBy = {};
  const lose = (role, endedAt) => {
    const queue = open.get(role) || [];
    const startedAt = queue.shift();
    if (!queue.length) open.delete(role);
    if (!startedAt) return;
    const end = Math.min(endedAt, startedAt + 4 * 3_600_000);
    const ms = Math.max(0, end - startedAt - overlap(startedAt, end, windows));
    lostMs += ms;
    lostRuns++;
    const b = (lostBy[role] ||= { runs: 0, ms: 0 });
    b.runs++;
    b.ms += ms;
  };
  const ordered = [...logs].sort((a, b) => String(a.ts || "").localeCompare(String(b.ts || "")));
  for (const r of ordered) {
    const t = Date.parse(r.ts || "");
    if (Number.isFinite(t) && t < since) continue;
    switch (r.event) {
      case "agent_invoke_start": {
        const role = r.role || "agent";
        if (SERIAL.has(role)) while (open.has(role)) lose(role, t);
        open.set(role, [...(open.get(role) || []), t]);
        break;
      }
      case "agent_invoke_complete": {
        const a = (agents[r.role || "agent"] ||= { runs: 0, ms: 0 });
        a.runs++;
        a.ms += Number(r.durationMs) || 0;
        {
          const queue = open.get(r.role || "agent") || [];
          queue.shift();
          if (!queue.length) open.delete(r.role || "agent");
        }
        break;
      }
      case "gate_a_check_done": {
        const c = (checks[r.check || "check"] ||= { runs: 0, ms: 0, failed: 0 });
        c.runs++;
        c.ms += Number(r.durationMs) || 0;
        if (r.passed === false) c.failed++;
        break;
      }
      case "issue_claim":
        counts.claims++;
        break;
      case "gate_a_retry_fixer":
        counts.gateAFixers++;
        break;
      case "gate_b_rejected_rework":
        counts.reviewRejections++;
        break;
      case "agent_interrupted_by_shutdown":
        lose(r.role || "agent", t);
        counts.interrupted++;
        break;
      case "run_next_prioritized_interrupted":
        counts.interrupted++;
        break;
      case "driver_turn_cap_continue":
        counts.turnCapContinues++;
        break;
      case "agent_invoke_failed":
        lose(r.role || "agent", t);
        counts.agentFailures++;
        break;
      case "shepherd_rebuild_on_main":
        counts.rebuilds++;
        break;
      default:
    }
  }
  // A run still open at the end: when a downtime began after it started, that is where it ended.
  for (const [role, queue] of [...open]) {
    for (const startedAt of [...queue]) {
      // A run with no recorded end counts as cut off only when the factory stopped within the hour after it began.
      // Otherwise its end was simply not logged against this issue (research runs), or it is still running.
      const cut = windows.find((w) => w.from >= startedAt && w.from - startedAt <= 60 * 60_000);
      if (cut) lose(role, cut.from);
      else queue.shift();
    }
    open.delete(role);
  }
  const agentMs = Object.values(agents).reduce((a, b) => a + b.ms, 0);
  const checkMs = Object.values(checks).reduce((a, b) => a + b.ms, 0);
  const building = kinds.building || 0;
  // Building time that was neither an agent nor a check: waiting for a container, start-up, restarts, orchestration.
  const between = Math.max(0, building - agentMs - checkMs - lostMs);
  const total = Object.values(kinds).reduce((a, b) => a + b, 0);
  const parts = [
    ...Object.entries(kinds).filter(([k]) => k !== "building").map(([k, ms]) => ({ what: k, ms })),
    { what: "agents working", ms: Math.min(agentMs, building || agentMs) },
    { what: "checks running", ms: Math.min(checkMs, building || checkMs) },
    { what: "agent runs that ended without a result", ms: lostMs },
    { what: "between steps (waiting for a container, restarts)", ms: between },
  ].filter((p) => p.ms > 0).sort((a, b) => b.ms - a.ms);
  return {
    issue,
    title: String(title || "").slice(0, 120),
    stage,
    finished: FINISHED.has(stage),
    totalMin: round(total),
    downMin: round(down),
    byKind: Object.fromEntries(Object.entries(kinds).map(([k, ms]) => [k, round(ms)])),
    byStage: Object.fromEntries(Object.entries(stages).map(([k, ms]) => [k, round(ms)])),
    agents: Object.fromEntries(Object.entries(agents).map(([k, v]) => [k, { runs: v.runs, min: round(v.ms) }])),
    checks: Object.fromEntries(Object.entries(checks).sort((a, b) => b[1].ms - a[1].ms).slice(0, 6).map(([k, v]) => [k, { runs: v.runs, failed: v.failed, min: round(v.ms) }])),
    counts,
    betweenStepsMin: round(between),
    lostAgentMin: round(lostMs),
    lostAgentRuns: lostRuns,
    lostByRole: Object.fromEntries(Object.entries(lostBy).map(([k, v]) => [k, { runs: v.runs, min: round(v.ms) }])),
    biggest: parts[0] ? { what: parts[0].what, min: round(parts[0].ms), share: total > 0 ? Math.round((100 * parts[0].ms) / total) : 0 } : null,
    parts: parts.slice(0, 5).map((p) => ({ what: p.what, min: round(p.ms) })),
  };
}

/**
 * The whole picture: where time went across pipelines, and what that says.
 * @param {ReturnType<typeof issueTime>[]} list
 * @param {{ windows?: Array<{ from: number, to: number }>, from?: number, to?: number }} [ctx]
 */
export function summarizeTime(list, { windows = [], from = 0, to = Date.now() } = {}) {
  const totals = {};
  const agent = {};
  const check = {};
  const counts = { claims: 0, gateAFixers: 0, reviewRejections: 0, interrupted: 0, turnCapContinues: 0, agentFailures: 0, rebuilds: 0 };
  let between = 0;
  let lostMin = 0;
  let lostRuns = 0;
  const lostByRole = {};
  for (const p of list) {
    lostMin += p.lostAgentMin || 0;
    lostRuns += p.lostAgentRuns || 0;
    for (const [k, v] of Object.entries(p.lostByRole || {})) {
      const b = (lostByRole[k] ||= { runs: 0, min: 0 });
      b.runs += v.runs;
      b.min += v.min;
    }
    for (const [k, min] of Object.entries(p.byKind)) totals[k] = (totals[k] || 0) + min;
    for (const [k, v] of Object.entries(p.agents)) {
      const a = (agent[k] ||= { runs: 0, min: 0 });
      a.runs += v.runs;
      a.min += v.min;
    }
    for (const [k, v] of Object.entries(p.checks)) {
      const c = (check[k] ||= { runs: 0, failed: 0, min: 0 });
      c.runs += v.runs;
      c.failed += v.failed;
      c.min += v.min;
    }
    for (const k of Object.keys(counts)) counts[k] += p.counts[k] || 0;
    between += p.betweenStepsMin;
  }
  const downMin = round(windows.reduce((a, w) => a + Math.max(0, Math.min(w.to, to) - Math.max(w.from, from)), 0));
  const windowMin = round(Math.max(0, to - from));
  const building = totals.building || 0;
  const agentMin = Object.values(agent).reduce((a, b) => a + b.min, 0);
  const checkMin = Object.values(check).reduce((a, b) => a + b.min, 0);
  const waiting = Object.entries(totals).filter(([k]) => k !== "building" && k !== "pull request" && k !== "deploy").sort((a, b) => b[1] - a[1]);
  const findings = [];
  if (windowMin > 0 && downMin / windowMin > 0.1) findings.push(`The factory was not running for ${Math.round(downMin / 60)} of the last ${Math.round(windowMin / 60)} hours (${windows.length} stop${windows.length === 1 ? "" : "s"}). Nothing moves while it is off.`);
  if (waiting[0] && waiting[0][1] > building) findings.push(`More time went to "${waiting[0][0]}" (${Math.round(waiting[0][1] / 60)} h) than to building (${Math.round(building / 60)} h).`);
  if (building > 0 && between / building > 0.4) findings.push(`${Math.round((100 * between) / building)}% of building time was neither an agent nor a check running: waiting for a container slot, restarts, or steps starting over.`);
  const fixer = agent.fixer?.runs || 0;
  const impl = agent.implementer?.runs || 0;
  if (impl > 0 && fixer / impl >= 2) findings.push(`${fixer} fixer runs for ${impl} implementer runs: rework, not first-time work, is most of the agent effort.`);
  if (counts.reviewRejections > 0 && counts.reviewRejections >= (agent.verifier?.runs || 0) / 3) findings.push(`The reviewer rejected ${counts.reviewRejections} time(s) in ${agent.verifier?.runs || 0} reviews.`);
  const slow = Object.entries(check).sort((a, b) => b[1].min - a[1].min)[0];
  if (slow && checkMin > 0 && slow[1].min / checkMin > 0.5) findings.push(`The check "${slow[0]}" is ${Math.round((100 * slow[1].min) / checkMin)}% of all check time (${slow[1].runs} runs, ${slow[1].min} min).`);
  if (lostRuns > 0 && lostMin >= Math.max(15, agentMin * 0.15)) findings.push(`${lostRuns} agent run(s) ended without a result (failed, or cut off by a restart): about ${Math.round(lostMin)} min of agent time that produced nothing, against ${agentMin} min that did.`);
  if (counts.interrupted >= 3) findings.push(`${counts.interrupted} runs were interrupted by a restart.`);
  if (counts.rebuilds > 0) findings.push(`${counts.rebuilds} pull request(s) were closed and rebuilt on the latest default branch.`);
  return {
    windowMin,
    downMin,
    stops: windows.length,
    totals,
    agentMin,
    checkMin,
    betweenStepsMin: between,
    lostAgentMin: lostMin,
    lostAgentRuns: lostRuns,
    lostByRole,
    agents: agent,
    checks: Object.fromEntries(Object.entries(check).sort((a, b) => b[1].min - a[1].min).slice(0, 8)),
    counts,
    findings,
  };
}

/**
 * Read the persisted log once for a window: each issue's records, and every timestamp (for downtime).
 * @param {{ logDir: string, since: number, now?: number }} input
 */
export function readWindow({ logDir, since, now = Date.now() }) {
  const byIssue = new Map();
  const minutes = new Set();
  const wanted = /"event":"(agent_invoke_start|agent_invoke_complete|agent_invoke_failed|gate_a_check_done|issue_claim|gate_a_retry_fixer|gate_b_rejected_rework|agent_interrupted_by_shutdown|run_next_prioritized_interrupted|driver_turn_cap_continue|shepherd_rebuild_on_main)"/;
  if (!logDir || !fs.existsSync(logDir)) return { byIssue, times: [] };
  const days = Math.min(14, Math.ceil((now - since) / 86_400_000) + 1);
  for (let d = days; d >= 0; d--) {
    const day = new Date(now - d * 86_400_000).toISOString().slice(0, 10);
    let text;
    try {
      text = fs.readFileSync(path.join(logDir, `factory-${day}.jsonl`), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (line.length < 40) continue;
      const t = Date.parse(line.slice(7, 31));
      if (!Number.isFinite(t) || t < since) continue;
      minutes.add(Math.floor(t / 60_000));
      if (!wanted.test(line)) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (!rec.issue) continue;
      const list = byIssue.get(Number(rec.issue)) || [];
      list.push(rec);
      byIssue.set(Number(rec.issue), list);
    }
  }
  const times = [since, ...[...minutes].sort((a, b) => a - b).map((m) => m * 60_000), now];
  return { byIssue, times };
}
