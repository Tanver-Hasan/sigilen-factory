import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { coordinateQueue, readOwnerDecisions, readyToQueue } from "../src/coordinator.mjs";
import { countChangedLines, runGateA } from "../src/gates.mjs";
import { buildInbox, digestText, weeklyReport } from "../src/ops.mjs";
import { isInfraFailure, releaseStaleClaims } from "../src/orchestrator.mjs";
import { StateStore } from "../src/state.mjs";

const LABELS = { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" };
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe" }).toString();
function repoWithOrigin() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-a2-"));
  git(tmp, "init", "-q", "--bare", "-b", "main", "origin.git");
  const wt = path.join(tmp, "wt");
  git(tmp, "clone", "-q", path.join(tmp, "origin.git"), wt);
  fs.mkdirSync(path.join(wt, ".github/workflows"), { recursive: true });
  fs.mkdirSync(path.join(wt, "src"));
  fs.writeFileSync(path.join(wt, ".github/workflows/ci.yml"), "on: pull_request\n");
  fs.writeFileSync(path.join(wt, "src/a.ts"), "export const a = 1;\n");
  git(wt, "add", "-A"); git(wt, "commit", "-q", "-m", "base"); git(wt, "push", "-q", "origin", "HEAD:main"); git(wt, "fetch", "-q", "origin");
  return { tmp, wt };
}

test("infrastructure failures are recognised (requeued instead of blocking the issue)", () => {
  assert.equal(isInfraFailure({ stderr: "/usr/local/bin/worker-entrypoint.sh: line 61: exec: devin: not found" }), true);
  assert.equal(isInfraFailure({ stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock" }), true);
  assert.equal(isInfraFailure({ rateLimited: true }), true);
  assert.equal(isInfraFailure({ stderr: "TypeError: x is not a function", stdout: "tests failed" }), false);
});

test("leftover 'in progress' markers with no pipeline and no activity for 2 hours go back in the queue", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-stale-"));
  const state = new StateStore(path.join(dir, "state.json"));
  const calls = [];
  try {
    const now = Date.parse("2026-11-28T12:00:00Z");
    const labelled = [{ number: 392, updatedAt: "2026-11-26T18:09:00Z" }, { number: 1231, updatedAt: "2026-11-28T11:59:00Z" }, { number: 1155, updatedAt: "2026-11-26T00:00:00Z" }];
    // editIssueLabels/commentOnIssue are real gh calls; give them a harmless stand-in on PATH.
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$@" >> ${dir}/gh.log\n`);
    fs.chmodSync(path.join(bin, "gh"), 0o755);
    const prevPath = process.env.PATH;
    process.env.PATH = `${bin}:${prevPath}`;
    try {
      const released = await releaseStaleClaims({
        config: { labels: LABELS },
        repoConfig: { owner: "o", name: "r" },
        state,
        livePipelines: [{ repo: "o/r", issueNumber: 1155 }],
        now,
        uptimeSec: 3600,
        fetchLabelled: async () => labelled,
      });
      assert.deepEqual(released, [392], "1231 is recent, 1155 has a live pipeline");
      assert.match(fs.readFileSync(path.join(dir, "gh.log"), "utf8"), /issue edit 392 .*--add-label factory:queued --remove-label factory:in-progress/);
      assert.deepEqual(await releaseStaleClaims({ config: { labels: LABELS }, repoConfig: { owner: "o", name: "r" }, state, livePipelines: [], now, uptimeSec: 60, fetchLabelled: async () => labelled }), [], "not right after a restart");
    } finally {
      process.env.PATH = prevPath;
    }
    void calls;
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Gate A reverts forbidden CI/config edits instead of failing, and enforces the size budget on first builds", async () => {
  const { tmp, wt } = repoWithOrigin();
  try {
    fs.writeFileSync(path.join(wt, ".github/workflows/ci.yml"), "on: push\n");
    fs.writeFileSync(path.join(wt, "src/a.ts"), "export const a = 2;\n");
    const repoConfig = { owner: "o", name: "r", defaultBranch: "main", forbiddenGatePaths: [".github/workflows/"], gateACommands: [{ name: "lint", cmd: "true" }] };
    const sandboxRunner = async () => ({ code: 0, stdout: "@@GATE_START:lint@@\n@@GATE_DONE:lint:0:5@@\n", stderr: "" });
    const gate = await runGateA({ config: { runtime: {} }, repoConfig, issue: { number: 1133, labels: [] }, worktreePath: wt, baseRepoPath: wt, changedFiles: [".github/workflows/ci.yml", "src/a.ts"], sandboxRunner });
    assert.equal(gate.passed, true, JSON.stringify(gate.results));
    assert.equal(fs.readFileSync(path.join(wt, ".github/workflows/ci.yml"), "utf8"), "on: pull_request\n", "reverted to main");

    fs.writeFileSync(path.join(wt, "src/big.ts"), Array.from({ length: 1300 }, (_, i) => `export const v${i} = ${i};`).join("\n"));
    fs.writeFileSync(path.join(wt, "src/big.test.ts"), Array.from({ length: 2000 }, () => "// test").join("\n"));
    const lines = await countChangedLines(wt, repoConfig);
    assert.ok(lines >= 1300 && lines < 1400, `tests are not counted: ${lines}`);
    const sized = await runGateA({ config: { runtime: {} }, repoConfig, issue: { number: 1, labels: [] }, worktreePath: wt, baseRepoPath: wt, changedFiles: ["src/a.ts", "src/big.ts"], sandboxRunner, enforceSize: true });
    assert.equal(sized.passed, false);
    assert.equal(sized.results[0].name, "change-size");
    assert.match(sized.results[0].output, /split_off/);
    const prPilot = await runGateA({ config: { runtime: {} }, repoConfig, issue: { number: 1, labels: [] }, worktreePath: wt, baseRepoPath: wt, changedFiles: ["src/a.ts", "src/big.ts"], sandboxRunner });
    assert.equal(prPilot.passed, true, "PR Pilot fixes of existing PRs are not size-checked");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Needs you lists issues waiting on GitHub too, oldest first, plus issues ready to queue", () => {
  const now = Date.parse("2026-11-28T00:00:00Z");
  const inbox = buildInbox({
    items: [{ issueNumber: 1148, stage: "blocked", reason: "x", updatedAt: "2026-11-27T20:00:00Z" }],
    waitingIssues: [{ number: 398, title: "Old question", updatedAt: "2026-11-13T00:00:00Z" }, { number: 1148, title: "dup", updatedAt: "2026-11-27T20:00:00Z" }],
    readyToQueue: [{ number: 1500, title: "Small fix", notes: "Ready" }],
    now,
  });
  assert.deepEqual(inbox.entries.map((e) => [e.kind, e.issue]), [["decision", 398], ["blocked", 1148], ["ready", 1500]]);
  assert.equal(inbox.entries[0].stale, true);
  assert.match(digestText(inbox), /\(1 waiting 7\+ days\)/);
});

test("the weekly report sums up throughput, first-try success, lead time and what blocks work", () => {
  const now = Date.parse("2026-11-28T00:00:00Z");
  const r = weeklyReport({
    now,
    attempts: [
      { startedAt: "2026-11-27T10:00:00Z", mergedAt: "2026-11-27T12:00:00Z", gateARetries: 0, verdicts: [{ passed: true }] },
      { startedAt: "2026-11-26T10:00:00Z", mergedAt: "2026-11-26T16:00:00Z", gateARetries: 2 },
      { startedAt: "2026-11-10T10:00:00Z", mergedAt: "2026-11-10T12:00:00Z" },
    ],
    items: [{ stage: "blocked", reason: "The implementer was stopped because there were no new changes" }, { stage: "blocked", reason: "CI failed (Verify)" }],
  });
  assert.equal(r.merged, 2);
  assert.equal(r.firstTryPct, 50);
  assert.equal(r.blocked, 2);
  assert.match(r.text, /2 PR\(s\) merged, 50% on the first try, median claim-to-merge 6 h\. Blocked now: 2 \(/);
});

test("the owner's decisions on waiting issues are read and applied once", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-dec-"));
  const calls = [];
  try {
    const store = { data: {}, save() {} };
    const api = {
      fetchOpenIssuesByLabel: async () => [{ number: 1139, title: "Request-unit quota" }, { number: 1145, title: "Split layout default" }, { number: 398, title: "Old" }],
      fetchIssueComments: async (_o, _n, num) =>
        num === 1139
          ? [{ createdAt: "2026-11-26T21:00:00Z", body: "## Architecture decision (owner, 26 Nov 2026)\n\nNot approved to implement." }]
          : num === 1145
            ? [{ createdAt: "2026-11-26T21:01:00Z", body: "## Architecture decision (owner)\n\nApproved: make split layout the default." }, { createdAt: "2026-11-27T00:00:00Z", body: "### Factory Blocked\n\nsomething" }]
            : [{ createdAt: "2026-11-13T00:00:00Z", body: "### Factory Escalation: Owner Approval Required" }],
      editIssueLabels: async (_o, _n, num, change) => calls.push(["labels", num, change]),
      commentOnIssue: async (_o, _n, num, body) => calls.push(["comment", num, body]),
      closeIssue: async (_o, _n, num) => calls.push(["close", num]),
    };
    let prompts = 0;
    const agent = async ({ prompt }) => {
      prompts++;
      assert.doesNotMatch(prompt, /#398/, "factory comments are not owner decisions");
      return { ok: true, stdout: '```json\n{"decisions":[{"number":1139,"decision":"defer","reason":"Not approved"},{"number":1145,"decision":"approve","reason":"Approved"}]}\n```' };
    };
    const config = { labels: LABELS, runtime: { reposDir: dir, stateFile: path.join(dir, "state.json") } };
    const applied = await readOwnerDecisions({ config, repoConfig: { owner: "o", name: "r" }, store, agent, api });
    assert.deepEqual(applied, [{ issue: 1139, decision: "defer" }, { issue: 1145, decision: "approve" }]);
    assert.ok(calls.some((c) => c[0] === "labels" && c[1] === 1139 && c[2].add.includes("deferred")));
    assert.ok(calls.some((c) => c[0] === "labels" && c[1] === 1145 && c[2].add.includes("factory:queued") && c[2].remove.includes("needs-owner-approval")));
    assert.deepEqual(await readOwnerDecisions({ config, repoConfig: { owner: "o", name: "r" }, store, agent, api }), [], "each comment is handled once");
    assert.equal(prompts, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the coordinator splits a too-large issue, triages the backlog, and skips runs when nothing changed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-coord2-"));
  const state = new StateStore(path.join(dir, "state.json"));
  const calls = [];
  try {
    const queued = [{ number: 1032, title: "Inbound SAML SP connections", body: "Huge", labels: [{ name: "factory:queued" }, { name: "P2" }], updatedAt: "2026-11-27T00:00:00Z" }];
    const gh = {
      fetchOpenIssuesByLabel: async (_o, _n, label) => (label === "factory:queued" ? queued : []),
      fetchOpenIssues: async () => [...queued.map((i) => ({ ...i, labels: ["factory:queued"] })), { number: 1500, title: "Small fix", body: "b", labels: [] }],
      fetchIssueComments: async () => [],
      fetchIssueStates: async () => new Map(),
      fetchIssueForUpdate: async () => null,
      editIssueBody: async () => {},
      createIssue: async (_o, _n, spec) => (calls.push(["create", spec.title]), { number: 2000 + calls.length }),
      editIssueLabels: async (_o, _n, num, change) => calls.push(["labels", num, change]),
      commentOnIssue: async (_o, _n, num, body) => calls.push(["comment", num, body]),
      closeIssue: async () => {},
    };
    const agent = async ({ prompt }) =>
      prompt.includes("#1500: Small fix") && !prompt.includes("#1032: Inbound")
        ? { ok: true, stdout: '```json\n{"issues":[{"number":1500,"ready":true,"notes":"Ready on main"}]}\n```' }
        : { ok: true, stdout: '```json\n{"issues":[{"number":1032,"ready":false,"split":[{"title":"SAML: metadata and connection model","body":"a"},{"title":"SAML: ACS endpoint","body":"b","after_previous":true}]}]}\n```' };
    const config = { labels: LABELS, runtime: { stateFile: path.join(dir, "state.json"), reposDir: dir } };
    const args = { config, repoConfig: { owner: "o", name: "r", defaultBranch: "main" }, state, agent, gh, mainWorktree: async () => ({ path: dir, basePath: dir, sha: "a".repeat(40) }), mainSha: async () => "a".repeat(40) };
    const run = await coordinateQueue(args);
    assert.equal(run.split, 1);
    assert.deepEqual(calls.filter((c) => c[0] === "create").map((c) => c[1]), ["SAML: metadata and connection model", "SAML: ACS endpoint"]);
    assert.ok(calls.some((c) => c[0] === "labels" && c[1] === 1032 && c[2].add.includes("epic")));
    assert.deepEqual(readyToQueue(config.runtime.stateFile, "o/r").map((r) => r.number), [1500], "backlog issue proposed for queueing");
    const again = await coordinateQueue(args);
    assert.match(again.skipped || "", /nothing changed/);
    assert.ok(!(await coordinateQueue({ ...args, force: true })).skipped, "Check queue now always runs");
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Needs you clears what was acted on: deferred or redesigning items, resolved watchdog conditions", async () => {
  const { createWatchdog } = await import("../src/ops.mjs");
  const inbox = buildInbox({
    items: [
      { issueNumber: 1, stage: "blocked", reason: "x", deferred: true },
      { issueNumber: 2, stage: "needs_owner_approval", reason: "y", redesigning: true },
      { issueNumber: 3, stage: "blocked", reason: "z" },
    ],
    waitingIssues: [{ number: 2, title: "being redesigned" }, { number: 1, title: "deferred" }],
    coordinator: { needDecision: 4 },
  });
  assert.deepEqual(inbox.entries.map((e) => e.issue), [3], "deferred and redesigning items are not waiting on you; no stale coordinator line");
  let t = 0;
  const w = createWatchdog({ alert: async () => {}, now: () => t, noProgressPasses: 2, stuckMinutes: 30 });
  w.recordPass({ results: [] }, { queued: 3 });
  w.recordPass({ results: [] }, { queued: 3 });
  assert.equal(w.status().active.length, 1, "no progress is active");
  w.recordPass({ results: [{}] }, { queued: 3 });
  t = 31 * 60_000;
  w.checkPipelines([{ repo: "o/r", issueNumber: 9, phase: "gate_a", updatedAt: new Date(0).toISOString() }]);
  assert.deepEqual(w.status().active.map((a) => a.title), ["Pipeline #9 looks stuck"], "progress resumed, so only the stuck pipeline remains");
  w.checkPipelines([]);
  assert.deepEqual(w.status().active, [], "the pipeline finished, so nothing is active");
  assert.ok(w.status().alerts.length >= 2, "history is kept, just not shown as needing you");
});

test("the Blocked screen lists blocked runs and GitHub-only blocked issues by cause, oldest first", async () => {
  const { buildBlockedList, blockCause } = await import("../src/ops.mjs");
  assert.equal(blockCause("The implementer was stopped because there were no new changes"), "agent stopped");
  assert.equal(blockCause("Factory PR #1258 exceeded PR Pilot fix retries (3): CI failed (Verify / Checks: FAILURE)."), "CI");
  assert.equal(blockCause("3 unresolved review item(s)"), "review findings");
  const now = Date.parse("2026-11-28T00:00:00Z");
  const list = buildBlockedList({
    now,
    items: [
      { issueNumber: 1146, stage: "blocked", reason: "Every implementer CLI failed (last: cursor, exit 124).", updatedAt: "2026-11-27T00:03:00Z", fixRejections: ["21:05 UTC: Gate B rejected the fix"] },
      { issueNumber: 1261, stage: "blocked", reason: "3 unresolved review item(s)", prNumber: 1261, updatedAt: "2026-11-20T00:00:00Z" },
      { issueNumber: 7, stage: "blocked", reason: "x", deferred: true },
      { issueNumber: 8, stage: "pr_open" },
    ],
    labelledIssues: [{ number: 538, title: "Old", updatedAt: "2026-11-01T00:00:00Z" }, { number: 1146, title: "dup" }],
  });
  assert.deepEqual(list.entries.map((e) => e.issue), [538, 1261, 1146], "oldest first; deferred and non-blocked excluded; no duplicates");
  assert.deepEqual(list.causes, { other: 1, "review findings": 1, "agent stopped": 1 });
  assert.deepEqual(list.entries[2].rejections, ["21:05 UTC: Gate B rejected the fix"]);
});

test("the blocked list and the inbox carry what the research agent concluded, and nothing when it has not looked", async () => {
  const { buildBlockedList, researchNote } = await import("../src/ops.mjs");
  assert.equal(researchNote({ issueNumber: 1 }), null);
  assert.equal(researchNote({ unblock: { key: "k" } }), null, "a research run that reached no verdict is not shown");
  const unblock = { key: "k", at: "2026-11-28T10:00:00Z", action: "needs_owner", rootCause: "x".repeat(2000), question: "Keep the old schema?", recommendation: "Keep it." };
  const note = researchNote({ unblock });
  assert.deepEqual({ ...note, rootCause: note.rootCause.length }, { action: "needs_owner", rootCause: 900, question: "Keep the old schema?", recommendation: "Keep it.", at: "2026-11-28T10:00:00Z" });
  const list = buildBlockedList({ now: Date.parse("2026-11-28T12:00:00Z"), items: [{ issueNumber: 5, stage: "blocked", reason: "r", updatedAt: "2026-11-28T00:00:00Z", unblock }, { issueNumber: 6, stage: "blocked", reason: "r", updatedAt: "2026-11-28T00:00:00Z" }] });
  assert.equal(list.entries.find((e) => e.issue === 5).research.question, "Keep the old schema?");
  assert.equal(list.entries.find((e) => e.issue === 6).research, null);
});
