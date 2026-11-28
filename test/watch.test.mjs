import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeWatch, appendSnapshot, buildSnapshot, parseDockerStats, pruneSnapshots, readSnapshots } from "../src/watch.mjs";

const T0 = Date.parse("2026-11-28T18:00:00Z");
const at = (min) => T0 + min * 60_000;
const system = (load1, memFreeGb) => ({ load1, cpus: 16, memTotalGb: 32, memFreeGb });

test("a snapshot records where issues are, what runs where, CLI health, log events and container use", () => {
  const stats = parseDockerStats('{"Name":"vf-worker-a","CPUPerc":"245.26%","MemUsage":"613.4MiB / 5GiB"}\n{"Name":"docker-flue-factory-1","CPUPerc":"7.77%","MemUsage":"1.2GiB / 31GiB"}\nnot json\n');
  assert.deepEqual(stats, [{ name: "vf-worker-a", cpuPct: 245.26, memMb: 613 }, { name: "docker-flue-factory-1", cpuPct: 7.77, memMb: 1229 }]);
  const snap = buildSnapshot({
    now: at(0),
    bootId: "host:1:abc",
    items: [
      { issueNumber: 1, stage: "implementing", updatedAt: "u1", linesChanged: 40 },
      { issueNumber: 2, stage: "blocked", updatedAt: "u2" },
      { issueNumber: 3, stage: "deployed", updatedAt: "u3" },
    ],
    pipelines: [{ issueNumber: 1, phase: "implementing", activeDriver: "claude", currentStep: "writing code" }],
    slots: 3,
    drivers: { claude: { status: "healthy" }, cursor: { status: "rate_limited", cooldownUntil: "2026-12-03T00:00:00Z" } },
    research: { total: 7, byKind: { task_brief: 4 }, limit: 40 },
    logs: [{ level: "error", event: "agent_invoke_failed" }, { level: "error", event: "agent_invoke_failed" }, { level: "warn", event: "driver_cooling_down_skip" }, { level: "info", event: "ignored" }],
    containers: stats,
    system: system(4.2, 20),
    attempts: [{ outcome: "blocked" }, { outcome: "blocked" }, { outcome: "merged" }],
  });
  assert.deepEqual(snap.stages, { implementing: 1, blocked: 1, deployed: 1 });
  assert.deepEqual(snap.issues.map((i) => i.n), [1, 2], "finished issues are not carried in every snapshot");
  assert.deepEqual(snap.running, [{ n: 1, phase: "implementing", driver: "claude", step: "writing code" }]);
  assert.deepEqual(snap.slots, { max: 3, used: 1 });
  assert.deepEqual(snap.logs, { errors: { agent_invoke_failed: 2 }, warns: { driver_cooling_down_skip: 1 } });
  assert.deepEqual(snap.attempts, { blocked: 2, merged: 1 });
  assert.equal(snap.drivers.cursor.status, "rate_limited");
});

test("snapshots are appended per day, read back for a window, and old days are pruned", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-watch-"));
  try {
    const stateFile = path.join(dir, "state.json");
    for (const min of [-600, -200, -5, 0]) appendSnapshot(stateFile, buildSnapshot({ now: at(min), system: system(1, 10) }));
    fs.appendFileSync(path.join(dir, "watch", "watch-2026-11-28.jsonl"), '{"at":"2026-11-28T17:59:00.000Z","cut off by a crash');
    assert.deepEqual(readSnapshots(stateFile, { hours: 5, now: at(0) }).map((s) => s.at), [new Date(at(-200)).toISOString(), new Date(at(-5)).toISOString(), new Date(at(0)).toISOString()]);
    fs.writeFileSync(path.join(dir, "watch", "watch-2026-10-01.jsonl"), "{}\n");
    pruneSnapshots(stateFile, 14, at(0));
    assert.deepEqual(fs.readdirSync(path.join(dir, "watch")).sort(), ["watch-2026-11-28.jsonl"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the analysis says what moved, what did not, how full the slots were and what limited throughput", () => {
  const drivers = { claude: { status: "healthy" }, cursor: { status: "rate_limited" }, devin: { status: "rate_limited" } };
  const mk = (min, issues, running, extra = {}) =>
    buildSnapshot({ now: at(min), bootId: extra.bootId || "b1", items: issues, pipelines: running, slots: 3, drivers, research: { total: extra.research ?? 5, byKind: {}, limit: 40 }, logs: extra.logs || [], system: extra.system || system(3, 20), containers: extra.containers || [], attempts: extra.attempts || [] });
  const snaps = [
    mk(0, [{ issueNumber: 1, stage: "implementing", updatedAt: "a" }, { issueNumber: 2, stage: "blocked", updatedAt: "b" }, { issueNumber: 3, stage: "approved", updatedAt: "c" }, { issueNumber: 4, stage: "gate_b_rework", updatedAt: "d" }, { issueNumber: 5, stage: "pr_open", updatedAt: "e" }], [{ issueNumber: 1, activeDriver: "claude" }], { attempts: [{ outcome: "blocked" }] }),
    mk(60, [{ issueNumber: 1, stage: "gate_a_passed", updatedAt: "a2" }, { issueNumber: 2, stage: "approved", updatedAt: "b2" }, { issueNumber: 3, stage: "approved", updatedAt: "c" }, { issueNumber: 4, stage: "gate_b_rework", updatedAt: "d" }, { issueNumber: 5, stage: "pr_open", updatedAt: "e2" }], [], { logs: [{ level: "error", event: "agent_invoke_failed" }], system: system(18, 1.5) }),
    mk(120, [{ issueNumber: 1, stage: "blocked", updatedAt: "a3" }, { issueNumber: 2, stage: "implementing", updatedAt: "b3" }, { issueNumber: 3, stage: "approved", updatedAt: "c" }, { issueNumber: 4, stage: "gate_b_rework", updatedAt: "d" }], [], { bootId: "b2", research: 9, logs: [{ level: "error", event: "agent_invoke_failed" }, { level: "warn", event: "driver_cooling_down_skip" }], containers: [{ name: "vf-worker-x", cpuPct: 310, memMb: 4100 }], attempts: [{ outcome: "blocked" }, { outcome: "blocked" }, { outcome: "merged" }] }),
  ];
  const r = analyzeWatch(snaps);
  assert.deepEqual(r.window, { from: snaps[0].at, to: snaps[2].at, hours: 2, snapshots: 3, restarts: 1 });
  assert.deepEqual(r.flow.finished, [5], "an issue that left the open list finished");
  assert.deepEqual(r.flow.newlyBlocked, [1]);
  assert.deepEqual(r.flow.unblocked, [2]);
  assert.deepEqual(r.flow.stuck, [{ issue: 4, stage: "gate_b_rework" }], "a working stage with no change at all");
  assert.deepEqual(r.flow.waitingWholeTime, [{ issue: 3, stage: "approved" }]);
  assert.deepEqual(r.flow.attempts, { blocked: 1, merged: 1 });
  assert.equal(r.flow.moved.find((m) => m.issue === 1).path, "implementing -> gate_a_passed -> blocked");
  assert.deepEqual(r.slots, { max: 3, averageUsed: 0.33, utilisationPct: 11, idleSnapshots: 2, snapshotsByCli: { claude: 1 } });
  assert.equal(r.clis.claude.usablePct, 100);
  assert.equal(r.clis.cursor.usablePct, 0);
  assert.deepEqual(r.errors, [{ event: "agent_invoke_failed", count: 2 }]);
  assert.equal(r.research.runsUsed, 4);
  assert.deepEqual({ peak: r.machine.loadPeak, minFree: r.machine.memFreeMinGb, workerMem: r.machine.workerMemPeakMb, workerCpu: r.machine.workerCpuPeakPct }, { peak: 18, minFree: 1.5, workerMem: 4100, workerCpu: 310 });
  const text = r.findings.join("\n");
  assert.match(text, /1 issue\(s\) finished, 2 moved between stages, 1 newly blocked, 1 unblocked in 2 h/);
  assert.match(text, /restarted 1 time/);
  assert.match(text, /Slots were 11% used on average/);
  assert.match(text, /Load peaked at 18 on 16 processors/);
  assert.match(text, /Free memory dropped to 1\.5 GB/);
  assert.match(text, /model quota, not the machine, limited throughput/);
  assert.deepEqual(analyzeWatch([]).findings, ["No snapshots were recorded in this window."]);
});
