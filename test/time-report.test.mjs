import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { downtimeWindows, issueTime, overlap, readWindow, summarizeTime } from "../src/time-report.mjs";

const T = (hhmm) => Date.parse(`2026-11-29T${hhmm}:00Z`);
const stage = (hhmm, from, to) => ({ at: new Date(T(hhmm)).toISOString(), type: "stage", data: { from, to } });
const log = (hhmm, event, extra = {}) => ({ ts: new Date(T(hhmm)).toISOString(), event, ...extra });

test("time the factory was not running is found from silence in the log", () => {
  const times = [T("03:00"), T("03:01"), T("03:02"), T("04:13"), T("22:09"), T("22:10")];
  // 03:02 -> 04:13 is 71 minutes of silence, 04:13 -> 22:09 is the machine being off.
  assert.deepEqual(downtimeWindows(times, 2 * 3_600_000), [{ from: T("04:13"), to: T("22:09") }]);
  assert.equal(overlap(T("03:44"), T("22:10"), [{ from: T("04:13"), to: T("22:09") }]), T("22:09") - T("04:13"));
});

test("one pipeline: time by stage with downtime taken out, and what the building time was spent on", () => {
  const windows = [{ from: T("04:13"), to: T("22:09") }];
  const t = issueTime({
    issue: 1091,
    title: "Org members",
    stage: "deployed",
    windows,
    now: T("22:30"),
    events: [
      stage("03:00", "approved", "implementing"),
      stage("03:27", "implementing", "gate_a_passed"),
      stage("03:28", "gate_a_passed", "gate_b_rework"),
      stage("03:44", "gate_b_rework", "pr_open"),
      stage("22:10", "pr_open", "merged"),
      stage("22:14", "merged", "deployed"),
    ],
    logs: [
      log("03:02", "issue_claim"),
      log("03:20", "agent_invoke_complete", { role: "implementer", durationMs: 12 * 60_000 }),
      log("03:26", "gate_a_check_done", { check: "ci-test", passed: true, durationMs: 4 * 60_000 }),
      log("03:27", "gate_a_check_done", { check: "lint", passed: true, durationMs: 1000 }),
      log("03:28", "gate_b_rejected_rework"),
      log("03:35", "agent_invoke_complete", { role: "fixer", durationMs: 5 * 60_000 }),
      log("03:40", "gate_a_check_done", { check: "ci-test", passed: false, durationMs: 4 * 60_000 }),
    ],
  });
  assert.equal(t.byKind.building, 44, "03:00 to 03:44");
  assert.equal(t.byKind["pull request"], 30, "03:44 to 04:13 and 22:09 to 22:10: the eighteen hours off are not the pull request's");
  assert.equal(t.downMin, (22 * 60 + 9) - (4 * 60 + 13));
  assert.equal(t.byKind.deploy, 4);
  assert.deepEqual(t.agents, { implementer: { runs: 1, min: 12 }, fixer: { runs: 1, min: 5 } });
  assert.deepEqual(t.checks["ci-test"], { runs: 2, failed: 1, min: 8 });
  assert.equal(t.betweenStepsMin, 44 - 17 - 8, "building time with neither an agent nor a check running");
  assert.equal(t.lostAgentMin, 0);
  assert.deepEqual(t.counts, { claims: 1, gateAFixers: 0, reviewRejections: 1, interrupted: 0, turnCapContinues: 0, agentFailures: 0, rebuilds: 0 });
  assert.deepEqual(t.biggest, { what: "pull request", min: 30, share: 38 });
});

test("the summary names what costs most", () => {
  const windows = [{ from: T("04:13"), to: T("22:09") }];
  const a = issueTime({ issue: 1, stage: "blocked", windows, now: T("23:00"), events: [stage("02:00", "approved", "implementing"), stage("03:00", "implementing", "waiting_dependency")], logs: [log("02:10", "agent_invoke_complete", { role: "implementer", durationMs: 600_000 }), log("02:30", "agent_invoke_complete", { role: "fixer", durationMs: 300_000 }), log("02:40", "agent_invoke_complete", { role: "fixer", durationMs: 300_000 }), log("02:50", "gate_b_rejected_rework"), log("02:55", "gate_a_check_done", { check: "ci-test", durationMs: 240_000, passed: true }), log("02:56", "gate_a_check_done", { check: "lint", durationMs: 1000, passed: true })] });
  const s = summarizeTime([a], { windows, from: T("00:00"), to: T("23:00") });
  assert.equal(s.stops, 1);
  assert.equal(s.downMin, 1076);
  assert.match(s.findings.join("\n"), /The factory was not running for 18 of the last 23 hours/);
  assert.match(s.findings.join("\n"), /More time went to "waiting for other work" \(2 h\) than to building \(1 h\)/);
  assert.match(s.findings.join("\n"), /2 fixer runs for 1 implementer runs/);
  assert.match(s.findings.join("\n"), /The check "ci-test" is 100% of all check time/);
});

test("the log is read once for a window, per issue, with a timestamp per active minute", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-time-"));
  try {
    const now = T("23:00");
    const lines = [
      { ts: "2026-11-29T03:00:05.000Z", level: "info", event: "issue_claim", issue: 7 },
      { ts: "2026-11-29T03:00:40.000Z", level: "info", event: "shepherd_pr_inspect", pr: 1 },
      { ts: "2026-11-29T03:05:00.000Z", level: "info", event: "agent_invoke_complete", issue: 7, role: "implementer", durationMs: 1000 },
      { ts: "2026-11-29T22:10:00.000Z", level: "info", event: "gate_a_check_done", issue: 8, check: "lint", passed: true, durationMs: 5 },
    ];
    fs.writeFileSync(path.join(dir, "factory-2026-11-29.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const w = readWindow({ logDir: dir, since: T("02:00"), now });
    assert.deepEqual([...w.byIssue.keys()].sort(), [7, 8]);
    assert.equal(w.byIssue.get(7).length, 2);
    const windows = downtimeWindows(w.times, 10 * 60_000);
    assert.ok(windows.some((x) => x.from === T("03:05") && x.to === T("22:10")), "the long silence is downtime");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an agent run that never reported a result is counted as time that produced nothing", () => {
  const windows = [{ from: T("04:13"), to: T("22:09") }];
  const t = issueTime({
    issue: 5,
    stage: "implementing",
    windows,
    now: T("22:30"),
    events: [stage("03:00", "approved", "implementing")],
    logs: [
      log("03:00", "agent_invoke_start", { role: "implementer" }),
      log("03:20", "agent_invoke_failed", { role: "implementer" }), // 20 minutes, no result
      log("03:21", "agent_invoke_start", { role: "implementer" }),
      log("03:30", "agent_invoke_start", { role: "implementer" }), // replaced by a new start: 9 minutes lost
      log("03:45", "agent_invoke_complete", { role: "implementer", durationMs: 15 * 60_000 }),
      log("04:00", "agent_invoke_start", { role: "fixer" }), // cut off when the machine went off at 04:13
      log("22:10", "agent_invoke_start", { role: "fixer" }), // still running: neither lost nor finished
    ],
  });
  assert.equal(t.lostAgentRuns, 3);
  assert.equal(t.lostAgentMin, 20 + 9 + 13);
  assert.equal(t.agents.implementer.min, 15);
  assert.equal(t.counts.agentFailures, 1);
  const s = summarizeTime([t], { windows, from: T("00:00"), to: T("22:30") });
  assert.match(s.findings.join("\n"), /3 agent run\(s\) ended without a result[^\n]*about 42 min of agent time that produced nothing, against 15 min that did/);
});

test("reviewers that run side by side are not read as one replacing the other", () => {
  const t = issueTime({
    issue: 6,
    stage: "gate_b",
    now: T("05:00"),
    events: [stage("03:00", "gate_a_passed", "gate_b")],
    logs: [
      log("03:00", "agent_invoke_start", { role: "verifier" }),
      log("03:00", "agent_invoke_start", { role: "verifier" }),
      log("03:02", "agent_invoke_complete", { role: "verifier", durationMs: 120_000 }),
      log("03:03", "agent_invoke_complete", { role: "verifier", durationMs: 180_000 }),
    ],
  });
  assert.equal(t.lostAgentRuns, 0);
  assert.deepEqual(t.agents.verifier, { runs: 2, min: 5 });
});
