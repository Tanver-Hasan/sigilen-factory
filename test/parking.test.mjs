import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildInbox } from "../src/ops.mjs";
import { checkParkingRelease, parkedBy, parkedGroup, parkedLabelsFor } from "../src/parking.mjs";
import { planBacklog } from "../src/scheduler.mjs";

const LABELS = { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" };
const VX = {
  owner: "o",
  name: "r",
  parking: {
    labels: ["sdk", "horizon:next", "horizon:later"],
    groups: { sdk: "SDK", integrations: "Integrations", "horizon:next": "Next", "horizon:later": "Later" },
    releaseWhen: { phaseLabels: ["phase-0", "phase-1", "phase-2", "phase-3"], release: ["sdk"] },
  },
};

test("parked issues: SDK and later-horizon work stays out unless brought back", () => {
  const parked = parkedLabelsFor(VX);
  assert.equal(parkedBy(["sdk", "horizon:now", "priority:P0"], parked), "sdk", "#432: sdk wins over horizon:now");
  assert.equal(parkedBy(["horizon:next", "integrations"], parked), "horizon:next");
  assert.equal(parkedBy(["sdk", "unparked"], parked), null, "brought back");
  assert.equal(parkedBy(["phase-2", "scalability"], parked), null);
  assert.equal(parkedGroup(["horizon:next", "integrations"], VX, parked), "Integrations");
  const { eligible, skipped } = planBacklog({
    issues: [
      { number: 432, title: "[SDK] Public repo", state: "OPEN", labels: ["factory:queued", "sdk"], body: "" },
      { number: 1, title: "Server work", state: "OPEN", labels: ["factory:queued", "phase-2"], body: "" },
    ],
    issueStates: new Map(),
    labelsConfig: LABELS,
    parkedLabels: parked,
  });
  assert.deepEqual(eligible.map((e) => e.issue.number), [1]);
  assert.deepEqual(skipped.map((s) => [s.issue.number, s.reason]), [[432, "parked"]], "not claimed even when queued");
});

test("Needs you: parked items move to a grouped 'Parked for later' section and are not counted", () => {
  const parked = parkedLabelsFor(VX);
  const inbox = buildInbox({
    waitingIssues: [
      { number: 432, title: "[SDK] Public repo", labels: ["sdk", "horizon:now"] },
      { number: 416, title: "Vercel Marketplace", labels: ["horizon:next", "integrations"] },
      { number: 1139, title: "Per-tenant traffic cap", labels: ["phase-2"] },
      { number: 399, title: "Mandates", labels: ["horizon:next", "unparked"] },
    ],
    parkedLabels: parked,
    parkGroup: (labels) => parkedGroup(labels, VX, parked),
  });
  assert.deepEqual(inbox.entries.map((e) => e.issue).sort((a, b) => a - b), [399, 1139], "only current decisions are listed and counted");
  assert.equal(inbox.total, 2);
  assert.deepEqual(inbox.parked.groups.map((g) => [g.name, g.items.map((i) => i.issue)]), [["SDK", [432]], ["Integrations", [416]]]);
});

test("SDK work is released once no open server-build phase issue remains", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-park-"));
  try {
    const stateFile = path.join(dir, "state.json");
    const open = (phaseLeft) => [
      { number: 432, labels: ["sdk"] },
      ...(phaseLeft ? [{ number: 1139, labels: ["phase-2"] }] : []),
      { number: 764, labels: ["phase-3", "horizon:later"] },
    ];
    assert.deepEqual(checkParkingRelease({ repoConfig: VX, stateFile, openIssues: open(true) }), [], "server work still open");
    assert.deepEqual(checkParkingRelease({ repoConfig: VX, stateFile, openIssues: open(false) }), ["sdk"], "only parked phase issues remain");
    assert.deepEqual(parkedLabelsFor(VX, stateFile), ["horizon:next", "horizon:later"], "sdk no longer parks");
    assert.deepEqual(checkParkingRelease({ repoConfig: VX, stateFile, openIssues: open(false) }), [], "released once");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("decision help: the issue context and the AI suggestion are shaped for the card", async () => {
  const { buildIssueContext, parseSuggestion } = await import("../src/ops.mjs");
  const ctx = buildIssueContext({
    issue: { number: 1139, title: "Per-tenant traffic cap", body: "<b>Cap</b> requests per plan.", labels: [{ name: "phase-2" }] },
    comments: [{ author: "owner", createdAt: "2026-11-26T21:00:00Z", body: "Not approved to implement." }],
    item: { stage: "needs_owner_approval", reason: "Waiting", prNumber: 1261, fixRejections: ["Gate B rejected the fix"] },
    pr: { reviewThreads: { nodes: [{ isResolved: false, path: "a.ts", line: 3, comments: { nodes: [{ body: "**High Severity** race" }] } }, { isResolved: true }] } },
  });
  assert.equal(ctx.body, "Cap requests per plan.");
  assert.deepEqual(ctx.labels, ["phase-2"]);
  assert.deepEqual(ctx.findings, [{ where: "a.ts:3", text: "**High Severity** race" }]);
  assert.match(ctx.markdown, /Factory status: needs owner approval — Waiting/);
  assert.match(ctx.markdown, /Gate B rejected the fix/);
  const s = parseSuggestion({ summary: "Caps traffic.", recommendation: "Defer", reason: "Owner said no.", suggested_instructions: "", questions: ["Which plan?", ""] });
  assert.deepEqual(s, { summary: "Caps traffic.", recommendation: "defer", reason: "Owner said no.", suggestedInstructions: "", questions: ["Which plan?"] });
  assert.equal(parseSuggestion({ recommendation: "ship it" }).recommendation, "discuss", "unknown recommendations fall back to discuss");
});

test("a merged PR closes open issues with the same title (copies on an epic)", async () => {
  const { closeSameTitleDuplicates } = await import("../src/shepherd.mjs");
  const closed = [];
  const res = await closeSameTitleDuplicates({
    repoConfig: { owner: "o", name: "r" },
    issueNumber: 1229,
    prNumber: 1262,
    title: "[Scale] Fan out hourly fleet sweeps per tenant (purge 500/run, rotation 1,000/run)",
    fetchOpen: async () => [
      { number: 1133, title: "[Scale]  Fan out hourly fleet sweeps per tenant (purge 500/run, rotation 1,000/run) " },
      { number: 1229, title: "[Scale] Fan out hourly fleet sweeps per tenant (purge 500/run, rotation 1,000/run)" },
      { number: 1300, title: "[Scale] Something else" },
    ],
    close: async (_o, _n, num, comment) => closed.push([num, comment]),
  });
  assert.deepEqual(res, [1133]);
  assert.match(closed[0][1], /Implemented by PR #1262 \(for #1229\)/);
});

test("the coordinator asks for the tooling label before building work that needs protected CI files", async () => {
  const { coordinateQueue } = await import("../src/coordinator.mjs");
  const { StateStore } = await import("../src/state.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-tool-"));
  const state = new StateStore(path.join(dir, "state.json"));
  const calls = [];
  try {
    const queued = [{ number: 1133, title: "[Scale] Fan out sweeps", body: "Use a queue", labels: [{ name: "factory:queued" }], updatedAt: "x" }];
    const gh = {
      fetchOpenIssuesByLabel: async (_o, _n, label) => (label === "factory:queued" ? queued : []),
      fetchIssueComments: async () => [],
      fetchIssueStates: async () => new Map(),
      editIssueLabels: async (_o, _n, num, change) => calls.push(["labels", num, change]),
      commentOnIssue: async (_o, _n, num, body) => calls.push(["comment", num, body]),
      createIssue: async () => null,
      fetchIssueForUpdate: async () => null,
      editIssueBody: async () => {},
      closeIssue: async () => {},
    };
    const agent = async ({ prompt }) => {
      assert.match(prompt, /protected_files/);
      return { ok: true, stdout: '```json\n{"issues":[{"number":1133,"ready":true,"protected_files":["scripts/ci-ensure-queues.mjs"],"notes":"A new queue consumer must be registered."}]}\n```' };
    };
    const run = await coordinateQueue({ config: { labels: LABELS, runtime: { stateFile: path.join(dir, "state.json"), reposDir: dir } }, repoConfig: { owner: "o", name: "r", defaultBranch: "main" }, state, agent, gh, mainWorktree: async () => ({ path: dir, basePath: dir, sha: "b".repeat(40) }), mainSha: async () => "" });
    assert.equal(run.decisions, 1);
    assert.ok(calls.some((c) => c[0] === "labels" && c[1] === 1133 && c[2].add.includes("needs-owner-approval")));
    assert.ok(calls.some((c) => c[0] === "comment" && /needs the `tooling` label/.test(c[2]) && /ci-ensure-queues\.mjs/.test(c[2])));
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
