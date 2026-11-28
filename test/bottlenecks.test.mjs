import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { bottleneckReport, stageHours, systemicFailures } from "../src/bottlenecks.mjs";
import { uiCoverageGap } from "../src/gates.mjs";
import { recoverForeignBlocks, tendWaitingIssues } from "../src/orchestrator.mjs";
import { StateStore } from "../src/state.mjs";

const labels = { queued: "factory:queued", inProgress: "factory:in-progress", blocked: "factory:blocked", needsApproval: "needs-owner-approval", readyForReview: "factory:ready-for-review" };
const repoConfig = { owner: "o", name: "demo", defaultBranch: "main" };
const T0 = Date.parse("2026-11-28T00:00:00Z");
const at = (h) => new Date(T0 + h * 3_600_000).toISOString();
const stage = (h, to) => ({ at: at(h), type: "stage", data: { to } });
const TYPECHECK = "Gate A failed (affected-typecheck) after 3 fix retries: ```\npackages/dashboard typecheck: src/pages/provisioning/OutboundScim.tsx(546,24): error TS7006: Parameter 'p' implicitly has an 'any' type.\npackages/dashboard typecheck: Failed";

test("hours per stage come from the stage changes, including the time spent waiting", () => {
  const events = [stage(0, "implementing"), stage(2, "approved"), stage(20, "gate_b_rework"), stage(21, "deployed"), { at: at(5), type: "log", data: {} }];
  assert.deepEqual(stageHours(events, T0 + 30 * 3_600_000), { implementing: 2, approved: 18, gate_b_rework: 1, deployed: 0 });
  assert.deepEqual(stageHours([stage(0, "approved")], T0 + 6 * 3_600_000), { approved: 6 }, "the current stage counts up to now");
});

test("the same failure on several issues is found as one systemic failure", () => {
  const items = [
    { issueNumber: 1155, stage: "blocked", reason: TYPECHECK.replace("3 fix retries", "2 fix retries") },
    { issueNumber: 1157, stage: "blocked", reason: TYPECHECK },
    { issueNumber: 1040, stage: "blocked", reason: "Independent Verifier rejected after 2 cycles: the criteria describe console behaviour" },
    { issueNumber: 1200, stage: "implementing", failures: [{ text: TYPECHECK }] },
  ];
  const found = systemicFailures(items);
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].issues, [1155, 1157, 1200]);
  assert.match(found[0].sample, /packages\/dashboard typecheck/);
});

test("the bottleneck report says where time goes, what stands idle and how much capacity there is", () => {
  const now = T0 + 48 * 3_600_000;
  const items = [
    { issueNumber: 1, stage: "approved", linesChanged: 1578, createdAt: at(0), updatedAt: at(27) },
    { issueNumber: 2, stage: "approved", linesChanged: 400, createdAt: at(10), updatedAt: at(40) },
    { issueNumber: 3, stage: "implementing", linesChanged: 50, createdAt: at(40), updatedAt: at(47) },
    { issueNumber: 4, stage: "blocked", reason: TYPECHECK, createdAt: at(1), updatedAt: at(46) },
    { issueNumber: 5, stage: "blocked", reason: TYPECHECK, createdAt: at(1), updatedAt: at(46) },
  ];
  const events = { 1: [stage(0, "implementing"), stage(3, "approved")], 2: [stage(10, "implementing"), stage(12, "approved")], 3: [stage(40, "implementing")], 4: [stage(1, "implementing"), stage(4, "blocked")], 5: [stage(1, "implementing"), stage(4, "blocked")] };
  const report = bottleneckReport({ items, eventsFor: (it) => events[it.issueNumber], running: new Set([3]), drivers: { claude: { status: "healthy" }, cursor: { status: "rate_limited", cooldownUntil: at(200) }, devin: { status: "rate_limited" } }, slots: 1, now, days: 7 });
  assert.equal(report.stages[0].kind, "waiting");
  assert.ok(report.waitingHours > report.workingHours);
  assert.deepEqual(report.idleStarted.map((i) => i.issue), [1, 2], "started issues nothing is running, oldest first; the running one is left out");
  assert.equal(report.idleStarted[0].idleHours, 21);
  assert.deepEqual(report.capacity, { slots: 1, usableClis: 1, clis: [{ name: "claude", status: "healthy", until: null }, { name: "cursor", status: "rate_limited", until: at(200) }, { name: "devin", status: "rate_limited", until: null }] });
  assert.equal(report.systemic.length, 1);
  const text = report.findings.join("\n");
  assert.match(text, /the queue, not the work, is where time goes/);
  assert.match(text, /2 started issues are standing idle for 1 slots/);
  assert.match(text, /Only 1 of 3 CLIs is usable/);
  assert.match(text, /The same failure hit issues #4, #5/);
});

test("UI coverage: a change that only adds tests is not asked to build the screens it tests", () => {
  const ui = ["packages/dashboard", "packages/ui"];
  const body = "## Acceptance criteria\n- The device approval screen shows an error for an invalid code.\n- Navigation to the consent screen works.";
  assert.equal(uiCoverageGap({ issueBody: body, changedFiles: ["packages/e2e/src/protocol.spec.ts", "packages/e2e/src/helpers/login.ts", "packages/e2e/README.md"], uiPackages: ui }), false, "browser end-to-end tests name screens because they test them");
  assert.equal(uiCoverageGap({ issueBody: body, changedFiles: ["packages/server/src/device.test.ts"], uiPackages: ui }), false);
  assert.equal(uiCoverageGap({ issueBody: body, changedFiles: ["packages/server/src/device.ts", "packages/server/src/device.test.ts"], uiPackages: ui }), true, "production code without the screens is still a gap");
  assert.equal(uiCoverageGap({ issueBody: body, changedFiles: ["docs/x.md"], uiPackages: ui }), true, "no code at all is still a gap");
});

test("issues blocked by a failure outside their reach are released; orphaned deploy fixes are queued; systemic failures are reported", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-recover-"));
  const state = new StateStore(path.join(dir, "state", "state.json"));
  try {
    const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
    write("repos/demo/packages/server/package.json", JSON.stringify({ name: "@d/server" }));
    write("repos/demo/packages/dashboard/package.json", JSON.stringify({ name: "@d/dashboard" }));
    const config = { labels, runtime: { stateFile: path.join(dir, "state", "state.json"), reposDir: path.join(dir, "repos") } };
    state.upsertItem("o/demo", 1155, { title: "A", stage: "blocked", reason: TYPECHECK, changedFiles: ["packages/server/src/a.ts"] });
    state.upsertItem("o/demo", 1157, { title: "B", stage: "blocked", reason: TYPECHECK, changedFiles: ["packages/server/src/b.ts", "architecture/threat-model/threats.json"] });
    state.upsertItem("o/demo", 1160, { title: "C", stage: "blocked", reason: TYPECHECK, changedFiles: ["packages/dashboard/src/x.tsx"] });
    state.upsertItem("o/demo", 1161, { title: "D", stage: "blocked", reason: "Independent Verifier rejected after 2 cycles", changedFiles: ["packages/server/src/a.ts"] });
    state.upsertItem("o/demo", 1136, { title: "E", stage: "deploy_failed", deployFixIssueNumber: 1208 });
    // Many issues waiting on many prerequisites must not push the deploy fix out of the sweep.
    for (let i = 0; i < 12; i++) state.upsertItem("o/demo", 2000 + i, { title: "W", stage: "waiting_dependency", waitingOn: [3000 + i] });

    const deferred = [];
    const released = await recoverForeignBlocks({ config, repoConfig, state, ensureIssue: async () => 1349, defer: async (a) => (deferred.push(a), [1349]) });
    assert.deepEqual(released.map((r) => r.issue).sort(), [1155, 1157], "the issue that edits the failing package, and the one blocked for another reason, are left");
    assert.deepEqual(deferred.map((d) => d.existing), [[1349], [1349]], "both wait on the same fix issue");
    assert.match(deferred[0].reason, /fails in packages\/dashboard, which this change does not touch/);
    assert.deepEqual(await recoverForeignBlocks({ config, repoConfig, state, ensureIssue: async () => 1349, defer: async () => [1349] }), [], "each block is looked at once");

    const edits = [];
    const tended = await tendWaitingIssues({ config, repoConfig, state, fetchIssue: async () => ({ state: "OPEN", labels: ["bug", "priority:P0"] }), editLabels: async (o, n, num, change) => edits.push({ num, ...change }) });
    assert.deepEqual(edits[0], { num: 1208, add: [labels.queued] }, "the deploy fix nobody queued is queued first");
    assert.equal(edits.length, 13, "and every waiting issue's prerequisite as well");
    assert.equal(tended.systemic.length, 1);
    const cuts = Object.values(JSON.parse(fs.readFileSync(path.join(dir, "state", "papercuts.json"), "utf8")).groups);
    assert.ok(cuts.some((c) => /The same failure stopped issues #1155, #1157, #1160/.test(c.detail)));
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
