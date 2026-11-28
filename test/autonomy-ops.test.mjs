import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { issueCreationGuard } from "../src/github.mjs";
import { backupState, buildInbox, checkCredentials, createWatchdog, digestText, runSelfTest } from "../src/ops.mjs";
import { evaluateMergePolicy } from "../src/policy.mjs";
import { planBacklog } from "../src/scheduler.mjs";

test("watchdog: no progress, repeated errors and quiet pipelines each alert once", () => {
  const alerts = [];
  let t = Date.parse("2026-11-28T10:00:00Z");
  const w = createWatchdog({ alert: async (a) => alerts.push(a.event), now: () => t, noProgressPasses: 3, repeatThreshold: 2, stuckMinutes: 30 });
  for (let i = 0; i < 4; i++) w.recordPass({ results: [] }, { queued: 5 });
  w.recordPass({ results: [], waitingOnOpenPrs: [1] }, { queued: 5 });
  w.recordError("factory_pass_failed", new Error('The "args" argument must be of type object'));
  w.recordError("factory_pass_failed", new Error('The "args" argument must be of type object'));
  const stuck = w.checkPipelines([{ repo: "o/r", issueNumber: 7, phase: "gate_a", updatedAt: "2026-11-28T09:00:00Z" }, { repo: "o/r", issueNumber: 8, phase: "pr_review", updatedAt: "2026-11-28T08:00:00Z" }]);
  w.checkPipelines([{ repo: "o/r", issueNumber: 7, phase: "gate_a", updatedAt: "2026-11-28T09:00:00Z" }]);
  assert.deepEqual(stuck.map((s) => s.issue), [7], "waiting for a review is not stuck");
  assert.deepEqual(alerts, ["watchdog_no_progress", "watchdog_repeated_error", "watchdog_stuck_pipeline"]);
});

test("self-test and login checks report what is wrong", async () => {
  const run = async (cmd, args) => (cmd === "gh" && args[0] === "api" && args[1] === "-i" ? { code: 0, stdout: "HTTP/2 200\ngithub-authentication-token-expiration: 2026-11-30 10:00:00 UTC\n" } : cmd === "claude" ? { code: 1, stderr: "not logged in" } : { code: 0, stdout: "ok" });
  const st = await runSelfTest({ repoConfig: { owner: "o", name: "r" }, clis: ["claude"], run, fetchQueue: async () => [1, 2] });
  assert.equal(st.ok, false);
  assert.deepEqual(st.checks.filter((c) => !c.ok).map((c) => c.name), ["cli:claude"]);
  const fetchImpl = async () => new Response(JSON.stringify({ success: true, result: { status: "expired" } }));
  const creds = await checkCredentials({ run, fetchImpl, env: { FACTORY_CF_ANALYTICS_TOKEN: "t" }, now: Date.parse("2026-11-28T00:00:00Z") });
  assert.deepEqual(creds.warnings.map((w) => w.name), ["github", "cloudflare-analytics"]);
});

test("backups snapshot SQLite consistently plus JSON, keeping the newest N days", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-backup-"));
  try {
    const db = new DatabaseSync(path.join(dir, "state.db"));
    db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (42);");
    fs.writeFileSync(path.join(dir, "lessons.json"), "{}");
    for (const d of ["2026-11-01", "2026-11-02"]) backupState(dir, { keep: 2, today: d });
    const res = backupState(dir, { keep: 2, today: "2026-11-03" });
    db.close();
    assert.deepEqual(res.saved.sort(), ["lessons.json", "state.db"]);
    assert.deepEqual(fs.readdirSync(path.join(dir, "backups")).sort(), ["2026-11-02", "2026-11-03"]);
    const copy = new DatabaseSync(path.join(dir, "backups", "2026-11-03", "state.db"));
    assert.equal(copy.prepare("SELECT x FROM t").get().x, 42);
    copy.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the inbox gathers everything that needs the owner, and the digest summarises it", () => {
  const inbox = buildInbox({
    items: [{ issueNumber: 1148, prNumber: 1261, stage: "needs_owner_approval", reason: "Design decision needed" }, { issueNumber: 1, stage: "pr_open" }],
    rulesPending: 2,
    credentials: { warnings: [{ name: "github", detail: "token expires soon" }] },
  });
  assert.deepEqual(inbox.entries.map((e) => e.kind), ["decision", "rules", "credentials"]);
  assert.match(digestText(inbox), /^3 item\(s\) need you:\n- #1148 \(PR #1261\) decision/);
});

test("issue creation: the same title within a day returns the existing issue; at most N per hour", () => {
  const now = Date.parse("2026-11-28T10:00:00Z");
  assert.deepEqual(issueCreationGuard("o/guard", "Main is broken: x", { now }), {});
  assert.equal(issueCreationGuard("o/guard2", "a", { now, maxPerHour: 0 }).limited, true);
});

test("security auto-merge is off by default and only for small, fully verified PRs when enabled", () => {
  const base = { repoConfig: { highRiskPathPrefixes: [] }, issueLabels: ["security"], changedFiles: ["a.ts"], linesChanged: 50, ciGreen: true, verifierPassed: true, unresolvedThreads: 0 };
  const policy = (sec) => ({ mode: "auto-verified", requireHumanLabels: ["security", "priority:P0"], securityAutoMerge: sec, maxFiles: 20, maxLines: 800 });
  assert.equal(evaluateMergePolicy({ ...base, mergePolicy: policy({ enabled: false }) }).autoMerge, false);
  assert.equal(evaluateMergePolicy({ ...base, mergePolicy: policy({ enabled: true }) }).autoMerge, true);
  assert.equal(evaluateMergePolicy({ ...base, issueLabels: ["security", "priority:P0"], mergePolicy: policy({ enabled: true }) }).autoMerge, false, "other human-only labels still block");
  assert.equal(evaluateMergePolicy({ ...base, linesChanged: 900, mergePolicy: policy({ enabled: true }) }).autoMerge, false);
});

test("approved research is built; unapproved research stays with the research agents", () => {
  const LABELS = { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" };
  const { eligible } = planBacklog({
    issues: [
      { number: 1, title: "[Scale] Design: shard users", state: "OPEN", labels: ["factory:queued"], body: "" },
      { number: 2, title: "[Scale] Design: signer placement", state: "OPEN", labels: ["factory:queued", "research-approved"], body: "" },
    ],
    issueStates: new Map(),
    labelsConfig: LABELS,
  });
  assert.deepEqual(eligible.map((e) => e.issue.number), [2]);
});

test("eval routing: a driver scoring far below the best is not picked first, but stays as failover", async () => {
  const { selectDistributedDrivers } = await import("../src/drivers/index.mjs");
  const config = { runtime: { implementerDriver: "claude", implementerFailover: "cursor,devin" } };
  const evalScorecards = [
    { driver: "claude", runs: 10, shipRatePct: 30, firstPassRatePct: 20 },
    { driver: "cursor", runs: 12, shipRatePct: 80, firstPassRatePct: 70 },
  ];
  const { assignments } = selectDistributedDrivers({ config, state: null, count: 2, evalScorecards });
  assert.ok(assignments.every((a) => a.primary !== "claude"), JSON.stringify(assignments));
  assert.ok(assignments.some((a) => a.failover.split(",").includes("claude")));
});

test("self-test: the git check uses the same GitHub credentials as the pipelines (private repos)", async () => {
  const { runSelfTest } = await import("../src/ops.mjs");
  const prev = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "test-token";
  const calls = [];
  try {
    const res = await runSelfTest({ repoConfig: { owner: "o", name: "r", defaultBranch: "main" }, queuedLabel: "q", run: async (cmd, args) => (calls.push([cmd, ...args]), { code: 0, stdout: "ok\n", stderr: "" }) });
    const git = calls.find((c) => c[0] === "git");
    assert.ok(git.includes("credential.helper=!gh auth git-credential"), JSON.stringify(git));
    assert.equal(res.checks.find((c) => c.name === "git")?.ok, true);
  } finally {
    if (prev === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = prev;
  }
});
