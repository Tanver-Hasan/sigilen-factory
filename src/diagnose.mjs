// One answer per pipeline to "what is it doing, and if nothing, why": built from the issue's record, its event log,
// what is running right now, the CLIs' cooldowns and the groundwork map. No model call; every statement names the
// fact it comes from, so a wrong diagnosis can be traced to a wrong record.

const DONE = new Set(["deployed", "completed", "deploy_skipped", "deploy_unverified", "closed"]);
const CODING = new Set(["implementing", "gate_a", "gate_a_passed", "gate_b", "gate_b_rework", "creating_pr"]);
const PR = new Set(["pr_open", "ready_for_review"]);
const AFTER_MERGE = new Set(["merged", "monitoring_deploy"]);
const SEVERITY = { stuck: 0, blocked: 1, needs_owner: 2, waiting: 3, running: 4, done: 5 };

const minutesSince = (iso, now) => {
  const t = Date.parse(iso || "");
  return Number.isFinite(t) ? Math.max(0, Math.round((now - t) / 60_000)) : null;
};
const ago = (m) => (m === null ? "at an unknown time" : m < 1 ? "just now" : m < 90 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`);
const clip = (s, n = 220) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);

/**
 * @param {{ item: any, events?: any[], live?: { pipeline?: any, workers?: any[] }, drivers?: Record<string, { until?: string, reason?: string }>,
 *           groundwork?: { roots?: number[], rootStatus?: Record<string, string>, holdsUp?: number[] }, slots?: { used: number, max: number },
 *           claimsOn?: boolean, quietMin?: number, now?: number, researchPending?: string | null, paused?: boolean }} input
 *   `events`: the issue's event log, in any order (state.listEvents returns it oldest first; it is sorted here).
 * @returns {{ issue: number, title: string, stage: string, state: "running" | "waiting" | "stuck" | "blocked" | "needs_owner" | "done",
 *             headline: string, waitingFor: string | null, next: string | null, lastActivityAt: string | null, idleMin: number | null,
 *             lastProblem: { at: string, event: string, detail: string } | null, facts: string[], severity: number }}
 */
export function diagnoseIssue({ item, events = [], live = {}, drivers = {}, groundwork = {}, slots = null, claimsOn = true, quietMin = 20, now = Date.now(), researchPending = null, paused = false }) {
  const stage = String(item?.stage || "unknown");
  const facts = [];
  // Newest first, whatever order the caller had: "the last problem" must be the latest one, not the first ever.
  events = [...events].sort((a, b) => String(b?.at || "").localeCompare(String(a?.at || "")));
  const lastEvent = events[0] || null;
  const lastActivityAt = [lastEvent?.at, item?.updatedAt, live.pipeline?.updatedAt].filter(Boolean).sort().pop() || null;
  const idleMin = minutesSince(lastActivityAt, now);
  const problem = events.find((e) => e.type === "log" && (e.data?.level === "error" || e.data?.level === "warn"));
  const lastProblem = problem ? { at: problem.at, event: String(problem.data?.event || ""), detail: clip(problem.data?.error || problem.data?.reason || "", 200) } : null;
  const cooling = Object.entries(drivers || {}).filter(([, c]) => c?.until && Date.parse(c.until) > now);
  const out = (state, headline, waitingFor = null, next = null) => ({
    issue: item?.issueNumber,
    title: clip(item?.title, 120),
    stage,
    state,
    headline: clip(headline, 300),
    waitingFor: waitingFor ? clip(waitingFor, 300) : null,
    next: next ? clip(next, 300) : null,
    lastActivityAt,
    idleMin,
    lastProblem,
    facts,
    severity: SEVERITY[state] ?? 9,
  });

  if (item?.failures?.length) facts.push(`${item.failures.length} recorded failure(s); last: ${clip(item.failures[item.failures.length - 1]?.text, 140)}`);
  if (item?.interruptedAt) facts.push(`last interrupted by a restart ${ago(minutesSince(item.interruptedAt, now))}`);
  if (item?.checkpointAt) facts.push(`work saved ${ago(minutesSince(item.checkpointAt, now))}${item.checkpointOnGithub === false ? " (on this machine only, not on GitHub)" : ""}`);
  if (item?.prNumber) facts.push(`pull request #${item.prNumber}`);
  if (groundwork.holdsUp?.length) facts.push(`holds up ${groundwork.holdsUp.length} issue(s): ${groundwork.holdsUp.map((n) => `#${n}`).join(", ")}`);
  if (item?.unblock?.action) facts.push(`research agent: ${item.unblock.action}${item.unblock.rootCause ? ` (${clip(item.unblock.rootCause, 140)})` : ""}`);

  if (DONE.has(stage)) return out("done", stage === "deployed" ? "Deployed and verified." : `Finished (${stage.replace(/_/g, " ")}).`);
  // Paused by the owner: nothing that needs an agent moves, and that is intended.
  if (paused && !item?.deferred && (CODING.has(stage) || PR.has(stage) || ["queued", "approved", "paused_rate_limit"].includes(stage))) {
    return out("waiting", `Paused by you${CODING.has(stage) ? `: its work is saved (it was at ${stage.replace(/_/g, " ")})` : ""}.`, "you to resume work", "Continues from where it stopped when you resume.");
  }

  const working = (live.workers || []).length > 0;
  // The same step failing again and again is not "running", whatever the card says: PR #1437's pass failed 365
  // times in ten hours on a broken working folder, and this view showed it as running with activity a minute ago.
  if (!working) {
    const steps = events.filter((e) => e.type === "durable_step");
    let failedInRow = 0;
    for (const s of steps) {
      if (s.data?.status !== "failed") break;
      failedInRow += 1;
    }
    if (failedInRow >= 3) {
      const first = steps[failedInRow - 1];
      return out("stuck", `The step "${clip(steps[0].data?.step, 60) || "unknown"}" has failed ${failedInRow >= steps.length ? `${failedInRow}+` : failedInRow} times in a row${first?.at ? ` since ${String(first.at).slice(0, 16).replace("T", " ")} UTC` : ""}: ${clip(steps[0].data?.detail, 180) || "no error recorded"}`, null, "It is retried on every pass, but the same error each time means it will not pass by itself.");
    }
  }
  // A card for an issue that is waiting to start, with no agent behind it and nothing happening, is a leftover.
  const leftoverCard = live.pipeline && !working && !CODING.has(stage) && !PR.has(stage) && !AFTER_MERGE.has(stage) && idleMin !== null && idleMin >= quietMin;
  if ((live.pipeline && !leftoverCard) || working) {
    const p = live.pipeline || {};
    const who = p.activeDriver ? ` (${p.activeDriver}${p.activeModel ? `/${p.activeModel}` : ""})` : "";
    const step = clip(p.currentStep || `${stage.replace(/_/g, " ")}`, 180);
    if (CODING.has(stage) && !working && idleMin !== null && idleMin >= quietMin) {
      return out("stuck", `Marked as running${who}, but no agent or check is running and nothing has happened for ${idleMin} min: ${step}`, null, "It is picked up on the next pass; if it stays like this, the step threw or is waiting for a container slot.");
    }
    // The step text usually names the agent already.
    return out("running", p.activeDriver && step.includes(p.activeDriver) ? step : `${step}${who}`, null, null);
  }

  if (researchPending === "running") return out("waiting", `With the research agent now: it is working out why this stopped (${clip(item?.reason, 160) || "no reason recorded"}).`, "the research agent", "It sends the work back with a plan, or asks you one question.");
  if (researchPending === "waiting") return out("waiting", `Handed to the research agent: ${clip(item?.reason, 200) || "stopped"}`, "the research agent (next pass)", "It sends the work back with a plan, or asks you one question.");
  if (stage === "blocked") {
    const research = item?.unblock?.action;
    const next =
      research === "needs_owner" ? "Waits for your answer to the research agent's question."
      : research === "factory_problem" ? "Retried once after the next factory update."
      : research ? `Research verdict: ${research}.`
      : "The research agent has not looked at it yet.";
    return out(research === "needs_owner" ? "needs_owner" : "blocked", `Blocked: ${clip(item?.reason, 240) || "no reason recorded"}`, null, next);
  }
  if (stage === "needs_owner_approval") return out("needs_owner", `Waits for your decision: ${clip(item?.reason, 220) || "approval needed"}`, "your decision", null);
  if (stage === "waiting_dependency") {
    const roots = groundwork.roots || [];
    const list = roots.map((n) => `#${n}${groundwork.rootStatus?.[n] ? ` (${groundwork.rootStatus[n].replace(/_/g, " ")})` : ""}`).join(", ");
    // Nothing open is left under it: the prerequisites have landed and it is simply next in line.
    if (roots.length === 0 && groundwork.roots) {
      const full = slots && slots.used >= slots.max;
      return out("waiting", "Its prerequisites have landed; it is back in line to start.", full ? `a free slot (${slots.used} of ${slots.max} in use)` : "its turn", !claimsOn ? "Claims are switched off." : null);
    }
    const blockedRoot = roots.some((n) => ["blocked", "needs_owner"].includes(groundwork.rootStatus?.[n]));
    return out(blockedRoot ? "blocked" : "waiting", `Waits for other work to land first${list ? `: ${list}` : ""}.`, list || `#${(item?.waitingOn || []).join(", #")}`, blockedRoot ? "A prerequisite is itself stopped: that is where to look." : "Starts by itself when the prerequisites are deployed.");
  }
  if (stage === "paused_rate_limit") {
    const soonest = cooling.map(([d, c]) => ({ d, until: c.until })).sort((a, b) => a.until.localeCompare(b.until))[0];
    return out("waiting", "Paused: every agent CLI is out of quota or cooling down.", cooling.map(([d, c]) => `${d} until ${c.until} (${c.reason || "cooldown"})`).join("; ") || "an agent CLI", soonest ? `Resumes when ${soonest.d} is back.` : "Resumes on the next pass.");
  }
  if (PR.has(stage)) {
    if (item?.stopRepeating && !item?.retriedByOwner) return out("needs_owner", `PR Pilot stopped on PR #${item.prNumber}: the same fix kept failing.`, "your retry or instructions", "It resumes by itself if the pull request changes (new commit, CI result, conflict state).");
    const act = item?.lastPilotAction;
    const quiet = idleMin !== null && idleMin >= 60;
    return out(quiet && !act ? "stuck" : "waiting", `PR #${item.prNumber} is open${act ? `; PR Pilot's last decision: ${String(act).replace(/_/g, " ")}${item.lastPilotAt ? ` (${ago(minutesSince(item.lastPilotAt, now))})` : ""}` : "; PR Pilot has not recorded a decision for it"}.`, "CI, review or merge", item?.durablePrPilot ? "A durable PR Pilot run checks it every 5 minutes." : "The regular PR Pilot pass checks it.");
  }
  if (AFTER_MERGE.has(stage)) return out(idleMin !== null && idleMin >= 240 ? "stuck" : "waiting", stage === "merged" ? `Merged; waiting for the deploy of PR #${item.prNumber}.` : `Deployed; watching the live checks for PR #${item.prNumber}.`, "the deploy", null);
  if (stage === "deploy_failed") return out("blocked", `The deploy failed${item?.deployFixIssueNumber ? `; fix issue #${item.deployFixIssueNumber}` : ""}.`, item?.deployFixIssueNumber ? `#${item.deployFixIssueNumber}` : null, null);

  if (CODING.has(stage)) {
    // A coding stage with nothing running: left behind by a restart or a step that threw.
    // Every build slot is in use: it is simply next in line, however long it has been quiet.
    const full = slots && slots.used >= slots.max;
    if (full) return out("waiting", `Recorded as ${stage.replace(/_/g, " ")}; its run was interrupted and it waits for a build slot to continue.`, `a free slot (${slots.used} of ${slots.max} in use)`, "Resumed from its saved work when a slot is free.");
    const lost = idleMin !== null && idleMin >= quietMin;
    return out(lost ? "stuck" : "waiting", `Recorded as ${stage.replace(/_/g, " ")}, but nothing is running for it${idleMin !== null ? ` (last activity ${ago(idleMin)})` : ""}.`, "the next pass to resume it", !claimsOn ? "Claims are switched off: nothing resumes until they are on." : cooling.length && cooling.length >= Object.keys(drivers).length ? "Every agent CLI is cooling down." : "Resumed from its saved work on the next pass, when a slot is free.");
  }
  if (item?.deferred && !DONE.has(stage)) return out("needs_owner", "Deferred by you: the factory leaves it alone until you resume it.", "you to resume it", null);
  if (stage === "queued" || stage === "approved") {
    const why = events.find((e) => e.type === "not_started");
    const reason = why ? `${String(why.data?.reason || "").replace(/_/g, " ")}${why.data?.detail ? ` (${clip(why.data.detail, 120)})` : ""}` : null;
    const full = slots && slots.used >= slots.max;
    return out("waiting", `In the queue${reason ? `; not started because: ${reason}` : ""}.`, reason || (full ? `a free slot (${slots.used} of ${slots.max} in use)` : "its turn"), !claimsOn ? "Claims are switched off." : null);
  }
  if (stage === "new" || stage === "unknown" || stage === "untracked") return out("waiting", "Known to the factory but not in its queue: it has no queued label and nothing has started.", "the queued label", null);
  return out("waiting", `Stage "${stage}": no rule describes it.`, null, null);
}

/**
 * Every unfinished pipeline with its diagnosis, worst first, and the totals.
 * @param {ReturnType<typeof diagnoseIssue>[]} list
 */
export function summarizeHealth(list) {
  const open = list.filter((d) => d.state !== "done").sort((a, b) => a.severity - b.severity || (b.idleMin ?? 0) - (a.idleMin ?? 0));
  const counts = {};
  for (const d of open) counts[d.state] = (counts[d.state] || 0) + 1;
  return { counts, pipelines: open };
}
