import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { coordinateQueue } from "../src/coordinator.mjs";
import { parseDependencies } from "../src/scheduler.mjs";
import { StateStore } from "../src/state.mjs";
import { tryResolveThreatModelConflict } from "../src/threat-model-merge.mjs";

// Merges in these tests create commits: give git an identity, so they pass on machines and containers without a global one.
for (const [k, v] of Object.entries({ GIT_AUTHOR_NAME: "factory-test", GIT_AUTHOR_EMAIL: "factory-test@localhost", GIT_COMMITTER_NAME: "factory-test", GIT_COMMITTER_EMAIL: "factory-test@localhost" })) process.env[k] ||= v;

const LABELS = { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" };

test("a conflict in a generated file is resolved by taking main's version and re-running the generator", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-gen-"));
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe" }).toString();
  try {
    git(tmp, "init", "-q", "--bare", "-b", "main", "origin.git");
    const seed = path.join(tmp, "seed");
    git(tmp, "clone", "-q", path.join(tmp, "origin.git"), seed);
    fs.mkdirSync(path.join(seed, "migrations"));
    fs.writeFileSync(path.join(seed, "gen.mjs"), 'import fs from "node:fs";\nfs.writeFileSync("bundle.generated.ts", "export const MIGRATIONS = " + JSON.stringify(fs.readdirSync("migrations").sort()) + ";\\n");\n');
    const regen = (dir) => execFileSync("node", ["gen.mjs"], { cwd: dir });
    regen(seed);
    git(seed, "add", "-A"); git(seed, "commit", "-q", "-m", "base"); git(seed, "push", "-q", "origin", "HEAD:main");
    git(seed, "checkout", "-q", "-b", "pr");
    fs.writeFileSync(path.join(seed, "migrations", "0002_pr.sql"), "-- pr");
    regen(seed); git(seed, "add", "-A"); git(seed, "commit", "-q", "-m", "pr migration"); git(seed, "push", "-q", "origin", "pr");
    git(seed, "checkout", "-q", "main");
    fs.mkdirSync(path.join(seed, "migrations"), { recursive: true });
    fs.writeFileSync(path.join(seed, "migrations", "0001_main.sql"), "-- main");
    regen(seed); git(seed, "add", "-A"); git(seed, "commit", "-q", "-m", "main migration"); git(seed, "push", "-q", "origin", "main");
    const wt = path.join(tmp, "wt");
    git(tmp, "clone", "-q", "-b", "pr", path.join(tmp, "origin.git"), wt);
    const res = await tryResolveThreatModelConflict({ worktreePath: wt, baseBranch: "main", generatedFiles: [{ path: "bundle.generated.ts", command: "node gen.mjs" }] });
    assert.equal(res.resolved, true, JSON.stringify(res));
    assert.equal(res.method, "regenerated_generated_files");
    assert.match(fs.readFileSync(path.join(wt, "bundle.generated.ts"), "utf8"), /\["0001_main.sql","0002_pr.sql"\]/, "both sides' migrations are in the regenerated file");
    assert.equal(git(wt, "status", "--porcelain").trim(), "", "merge committed");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("the coordinator declares hidden dependencies, opens missing prerequisites and raises owner questions before building", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-coord-"));
  const state = new StateStore(path.join(dir, "state.json"));
  const calls = [];
  const issues = [
    { number: 1094, title: "Organization connections", body: "Spec", labels: [{ name: "factory:queued" }, { name: "priority:P2" }] },
    { number: 1096, title: "Identifier-first login", body: "Spec", labels: [{ name: "factory:queued" }] },
    { number: 1093, title: "Membership contract", body: "Spec", labels: [{ name: "factory:queued" }] },
    { number: 1090, title: "Organizations", body: "Spec", labels: [{ name: "factory:queued" }] },
    { number: 1237, title: "Leaked creds (copy)", body: "Spec", labels: [{ name: "factory:queued" }] },
  ];
  const gh = {
    fetchOpenIssuesByLabel: async () => issues,
    fetchIssueStates: async () => new Map([[1090, "OPEN"]]),
    fetchIssueForUpdate: async (_o, _n, num) => ({ number: num, body: "Spec", state: "OPEN" }),
    editIssueBody: async (_o, _n, num, body) => calls.push(["body", num, body]),
    commentOnIssue: async (_o, _n, num, body) => calls.push(["comment", num, body]),
    editIssueLabels: async (_o, _n, num, change) => calls.push(["labels", num, change]),
    createIssue: async (_o, _n, spec) => (calls.push(["create", spec.title]), { number: 1300 }),
    closeIssue: async (_o, _n, num, comment) => calls.push(["close", num, comment]),
    fetchIssueComments: async (_o, _n, num) => (num === 1237 ? [{ body: "## Do not implement this issue\n\nThis is a copy of #1154 on epic #1128." }] : []),
  };
  const agent = async ({ prompt }) => {
    assert.match(prompt, /#1094: Organization connections/);
    return {
      ok: true,
      stdout: "```json\n" + JSON.stringify({ issues: [
        { number: 1094, ready: false, depends_on: [1090], notes: "Builds on organizations from #1090." },
        { number: 1096, ready: false, depends_on: [], missing_prerequisites: [{ title: "Add ORGANIZATIONS_ENABLED flag", body: "flag" }] },
        { number: 1093, ready: false, needs_decision: "Should membership be per tenant or per organization?" },
        { number: 1090, ready: true },
      ] }) + "\n```",
    };
  };
  try {
    const run = await coordinateQueue({
      config: { labels: LABELS, runtime: { stateFile: path.join(dir, "state.json") } },
      repoConfig: { owner: "o", name: "r", defaultBranch: "main" },
      state,
      agent,
      gh,
      mainWorktree: async () => ({ path: dir, basePath: dir, sha: "a".repeat(40) }),
    });
    assert.deepEqual([run.checked, run.declared, run.created, run.decisions, run.duplicates], [5, 2, 1, 1, 1]);
    assert.ok(calls.some((c) => c[0] === "close" && c[1] === 1237 && /Duplicate of #1154/.test(c[2])), "the marked copy is closed, not analysed");
    const body1094 = calls.find((c) => c[0] === "body" && c[1] === 1094)[2];
    assert.deepEqual(parseDependencies(body1094, 1094), [1090], "the scheduler now holds #1094 until #1090 lands");
    assert.deepEqual(parseDependencies(calls.find((c) => c[0] === "body" && c[1] === 1096)[2], 1096), [1300], "the missing prerequisite got an issue");
    assert.ok(calls.some((c) => c[0] === "labels" && c[1] === 1093 && c[2].add.includes("needs-owner-approval")));
    assert.ok(!calls.some((c) => c[1] === 1090), "a ready issue is left alone");
    const again = await coordinateQueue({ config: { labels: LABELS, runtime: { stateFile: path.join(dir, "state.json") } }, repoConfig: { owner: "o", name: "r" }, state, agent, gh, mainWorktree: async () => ({ path: dir, basePath: dir, sha: "a".repeat(40) }) });
    assert.equal(again.checked, 0, "nothing re-checked until main changes or a day passes");
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
