import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { errorFiles, failureBeyondReach, mainBrokenIssue, mainBrokenMarker, reachOf } from "../src/gate-a-reach.mjs";
import { ensureMainBrokenIssue, findDependencyCycles, findInterruptedResumableIssues, loadStartedOutsideEpic, queuePrerequisites, tendWaitingIssues } from "../src/orchestrator.mjs";
import { workspaceDependencies } from "../src/past-work.mjs";
import { StateStore } from "../src/state.mjs";
import { buildEvidence, decideUnblock, normalizeDiagnosis, researchBlockedIssues, selectUnblockCandidates } from "../src/unblock-research.mjs";

const labels = { queued: "factory:queued", inProgress: "factory:in-progress", blocked: "factory:blocked", needsApproval: "needs-owner-approval", readyForReview: "factory:ready-for-review" };
const repoConfig = { owner: "o", name: "demo", defaultBranch: "main" };
const write = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-reach-"));
  const pkg = (d, name, deps = {}) => write(dir, `packages/${d}/package.json`, JSON.stringify({ name, dependencies: deps }));
  pkg("core", "@d/core");
  pkg("ui", "@d/ui", { "@d/core": "workspace:*" });
  pkg("dashboard", "@d/dashboard", { "@d/ui": "workspace:*" });
  pkg("server", "@d/server", { "@d/core": "workspace:*" });
  return dir;
}

// The real failure that blocked VerifyX #1155 and #1157 (both changed only the server).
const DASHBOARD_FAILURE = [
  "error TS2322: Type '{ size: number; className: string; }' is not assignable to type 'IntrinsicAttributes & IconProps'.",
  "packages/dashboard typecheck: src/pages/provisioning/OutboundScim.tsx(546,24): error TS7006: Parameter 'p' implicitly has an 'any' type.",
  "packages/dashboard typecheck: Failed",
  "packages/server typecheck: Failed",
].join("\n");

test("a Gate A failure in a package the change cannot affect is not the change's failure", () => {
  const dir = workspace();
  try {
    assert.deepEqual(errorFiles(DASHBOARD_FAILURE), ["packages/dashboard/src/pages/provisioning/OutboundScim.tsx"]);
    assert.deepEqual([...reachOf(["packages/core/src/a.ts"], workspaceDependencies(dir))].sort(), ["packages/core", "packages/dashboard", "packages/server", "packages/ui"]);
    assert.deepEqual([...reachOf(["packages/server/src/a.ts"], workspaceDependencies(dir))], ["packages/server"]);

    const server = failureBeyondReach({ output: DASHBOARD_FAILURE, changedFiles: ["packages/server/src/index.ts", "architecture/threat-model/threats.json"], checkoutPath: dir });
    assert.equal(server.foreign, true, "the dashboard does not depend on the server");
    assert.deepEqual(server.packages, ["packages/dashboard"]);

    const no = (changedFiles, output = DASHBOARD_FAILURE) => failureBeyondReach({ output, changedFiles, checkoutPath: dir });
    assert.equal(no(["packages/core/src/a.ts"]).foreign, false, "the dashboard depends on core through ui");
    assert.equal(no(["packages/dashboard/src/other.tsx"]).foreign, false, "the change edits the failing package");
    assert.equal(no(["packages/server/src/a.ts", "pnpm-lock.yaml"]).foreign, false, "a lock file change can affect any package");
    assert.equal(no(["packages/server/src/a.ts", "tsconfig.base.json"]).foreign, false);
    assert.equal(no(["packages/server/src/a.ts"], "Something failed with no file named").foreign, false, "nothing located: nothing concluded");
    assert.equal(no([]).foreign, false);

    const issue = mainBrokenIssue({ check: "affected-typecheck", verdict: server, output: DASHBOARD_FAILURE, foundOn: 1157 });
    assert.equal(issue.title, "Main is broken: affected-typecheck fails in packages/dashboard");
    assert.match(issue.body, /found on #1157[\s\S]*TS7006[\s\S]*not by loosening the check/);
    assert.ok(issue.body.includes(mainBrokenMarker("affected-typecheck", ["packages/dashboard"])));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("one open issue asks for main to be fixed: found by its marker, or opened as a top-priority queued bug", async () => {
  const verdict = { packages: ["packages/dashboard"], files: ["packages/dashboard/src/x.tsx"] };
  const created = [];
  const args = { config: { labels }, repoConfig, check: "affected-typecheck", verdict, output: "error", foundOn: 5, create: async (o, n, spec) => (created.push(spec), { number: 900 }) };
  assert.equal(await ensureMainBrokenIssue({ ...args, find: async () => [] }), 900);
  assert.deepEqual(created[0].labels, ["bug", "priority:P0", "factory:queued"]);
  // A second issue hitting the same failure waits on the same fix issue.
  assert.equal(await ensureMainBrokenIssue({ ...args, find: async () => [{ number: 800 }, { number: 900 }], fetchIssue: async (o, n, num) => ({ state: num === 800 ? "CLOSED" : "OPEN" }) }), 900);
  assert.equal(created.length, 1, "no duplicate was opened");
  // The failure comes back after its fix issue was closed: no second issue, so a wrong diagnosis cannot loop.
  assert.equal(await ensureMainBrokenIssue({ ...args, find: async () => [{ number: 800 }], fetchIssue: async () => ({ state: "CLOSED" }) }), null);
  assert.equal(created.length, 1);
});

test("approved work never waits on work nobody will start: open, untouched prerequisites are queued", async () => {
  const issues = {
    10: { state: "OPEN", labels: [] },
    11: { state: "OPEN", labels: ["factory:queued"] },
    12: { state: "OPEN", labels: ["needs-owner-approval"] },
    13: { state: "CLOSED", labels: [] },
    14: { state: "OPEN", labels: ["deferred"] },
    15: { state: "OPEN", labels: [{ name: "horizon:later" }] },
    16: { state: "OPEN", labels: ["epic"] },
  };
  const edits = [];
  const args = { config: { labels }, repoConfig: { ...repoConfig, parking: { labels: ["horizon:later"] } }, fetchIssue: async (o, n, num) => issues[num], editLabels: async (o, n, num, change) => edits.push({ num, ...change }) };
  assert.deepEqual(await queuePrerequisites({ ...args, numbers: [10, 11, 12, 13, 14, 15, 16, 10] }), [10]);
  assert.deepEqual(edits, [{ num: 10, add: ["factory:queued"] }], "queued, waiting on you, closed, deferred, parked and epics are left alone");
});

test("waiting issues are tended on every pass: prerequisites queued, dependency cycles reported", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-tend-"));
  const state = new StateStore(path.join(dir, "state.json"));
  try {
    state.upsertItem("o/demo", 1, { stage: "waiting_dependency", waitingOn: [2, 50] });
    state.upsertItem("o/demo", 2, { stage: "waiting_dependency", waitingOn: [3] });
    state.upsertItem("o/demo", 3, { stage: "waiting_dependency", waitingOn: [1] });
    state.upsertItem("o/demo", 4, { stage: "waiting_dependency", waitingOn: [51] });
    assert.deepEqual(findDependencyCycles(state.listItems(), "o/demo").map((c) => [...c].sort()), [[1, 2, 3]]);
    assert.deepEqual(findDependencyCycles([{ stage: "waiting_dependency", issueNumber: 4, waitingOn: [51] }]), []);
    const edits = [];
    const res = await tendWaitingIssues({ config: { labels, runtime: { stateFile: path.join(dir, "state.json") } }, repoConfig, state, fetchIssue: async () => ({ state: "OPEN", labels: [] }), editLabels: async (o, n, num) => edits.push(num) });
    assert.deepEqual(res.queued.sort(), [50, 51], "prerequisites outside the waiting set are queued; waiting issues themselves are not");
    assert.equal(res.cycles.length, 1);
    assert.match(JSON.parse(fs.readFileSync(path.join(dir, "papercuts.json"), "utf8")).groups[Object.keys(JSON.parse(fs.readFileSync(path.join(dir, "papercuts.json"), "utf8")).groups)[0]].detail, /Dependency cycle: issues #/);
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("finish what is started: by stage, then work already done, then the longest wait; other epics included", async () => {
  const items = [
    { repo: "o/demo", issueNumber: 1, stage: "approved", createdAt: "2026-11-26T10:00:00Z", updatedAt: "2026-11-27T00:00:00Z", linesChanged: 1578 },
    { repo: "o/demo", issueNumber: 2, stage: "approved", createdAt: "2026-11-28T08:00:00Z", updatedAt: "2026-11-28T15:00:00Z", linesChanged: 0 },
    { repo: "o/demo", issueNumber: 3, stage: "approved", createdAt: "2026-11-27T08:00:00Z", updatedAt: "2026-11-28T16:00:00Z", linesChanged: 0 },
    { repo: "o/demo", issueNumber: 4, stage: "gate_b_rework", createdAt: "2026-11-28T09:00:00Z", updatedAt: "2026-11-28T09:30:00Z", implCompleted: true },
    { repo: "o/demo", issueNumber: 5, stage: "approved", createdAt: "2026-11-25T08:00:00Z", prNumber: 77 },
    { repo: "o/demo", issueNumber: 6, stage: "gate_b_rework", createdAt: "2026-11-26T08:00:00Z", prNumber: 78, draftPr: true },
  ];
  const state = { listItems: () => items };
  const issues = [1, 2, 3, 4].map((number) => ({ number, state: "OPEN", labels: [], hasOpenPr: false }));
  const order = findInterruptedResumableIssues({ repoFull: "o/demo", issues, state, labelsConfig: labels, activePipelineIssues: new Set() }).map((i) => i.number);
  assert.deepEqual(order, [4, 1, 3, 2], "the rework first, then the issue with work done that waited two days, then oldest first");

  // Issues of another epic are not in the loaded epic's list: they are fetched so a free slot can finish them.
  const fetched = [];
  const outside = await loadStartedOutsideEpic({ repoConfig, state, knownNumbers: new Set([2, 3, 4]), fetchIssue: async (o, n, num) => (fetched.push(num), { number: num, state: "OPEN", labels: [], hasOpenPr: false }) });
  assert.deepEqual(fetched, [6, 1], "started issues the epic's list lacks, without a pull request in review (an early draft is still work in progress)");
  assert.deepEqual(outside.map((i) => i.number), [6, 1]);
});

test("an agent's question for the owner goes to the research agent first", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-ask-"));
  const state = new StateStore(path.join(dir, "state.json"));
  try {
    state.upsertItem("o/demo", 7, { title: "Revoke invitations", stage: "needs_owner_approval", reason: "Should a revoked invitation be deleted or kept with revoked_at?" });
    state.upsertItem("o/demo", 8, { title: "New signer", stage: "needs_owner_approval", reason: "This needs a new npm dependency for the signing algorithm; approve?" });
    assert.deepEqual(selectUnblockCandidates({ items: state.listItems(), repoFull: "o/demo" }).map((i) => i.issueNumber).sort(), [7, 8]);
    assert.match(buildEvidence({ item: state.getItem("o/demo", 7) }), /### The question an agent stopped to ask the owner[\s\S]*First decide whether the repository already answers it/);

    const answer = { root_cause: "Members are soft-deleted with revoked_at; invitations follow the same convention.", evidence: ["packages/server/src/members.ts: revoked_at"], action: "retry_with_plan", confidence: "high", plan: ["1. Decision: keep the row and set revoked_at, as packages/server/src/members.ts does", "2. Add the route and its tests"] };
    const calls = { labels: [], comments: [] };
    const done = await researchBlockedIssues({
      config: { labels, runtime: {} }, repoConfig, state, basePath: dir, extractJson: (t) => JSON.parse(t), limit: 5,
      invoke: async () => ({ ok: true, stdout: JSON.stringify(answer), driver: "claude" }),
      api: { editIssueLabels: async (o, n, issue, change) => calls.labels.push({ issue, ...change }), commentOnIssue: async (o, n, issue, body) => calls.comments.push({ issue, body }) },
    });
    assert.deepEqual(done.map((d) => `${d.issue}:${d.action}`).sort(), ["7:retry_with_plan", "8:needs_owner"]);
    // Answered from the code: back in the queue with the decision as instructions, and no longer waiting on the owner.
    assert.equal(state.getItem("o/demo", 7).stage, "approved");
    assert.match(state.getItem("o/demo", 7).retryPlan, /Decision: keep the row and set revoked_at/);
    assert.deepEqual(calls.labels.find((l) => l.issue === 7), { issue: 7, add: [labels.queued], remove: [labels.blocked, labels.inProgress, labels.needsApproval] });
    // Dependencies, cryptography, secrets and production infrastructure always stay with the owner, with the agent's input attached.
    assert.equal(state.getItem("o/demo", 8).stage, "needs_owner_approval");
    assert.match(calls.comments.find((c) => c.issue === 8).body, /Not acted on automatically: cryptography, new dependencies, secrets and production infrastructure are always the owner's decision/);
    assert.equal(decideUnblock(normalizeDiagnosis(answer), { stage: "needs_owner_approval", reason: "Rotate the secret in production Cloudflare?" }).action, "needs_owner");
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
