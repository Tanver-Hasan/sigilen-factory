import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { saveCheckpoint } from "../src/checkpoint.mjs";
import { egressProxyArgs } from "../src/drivers/sandbox.mjs";
import { commentOnIssue, dryRunActions, isGhMutation, mergePullRequest } from "../src/github.mjs";
import { formatEvidence } from "../src/orchestrator.mjs";
import { renderAffectedTestCommand } from "../src/scoped-tests.mjs";
import { StateStore } from "../src/state.mjs";
import { createIssueWorktree, ensureWarmWorktrees } from "../src/worktree.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe" }).toString();
function fakeGh(dir) {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$@" >> ${dir}/gh.log\necho "[]"\n`);
  fs.chmodSync(path.join(bin, "gh"), 0o755);
  return { log: () => (fs.existsSync(path.join(dir, "gh.log")) ? fs.readFileSync(path.join(dir, "gh.log"), "utf8") : ""), bin };
}
async function withEnv(vars, fn) {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
}

test("dry run: GitHub writes become recorded no-ops, reads still run", async () => {
  assert.equal(isGhMutation(["issue", "comment", "1"]), true);
  assert.equal(isGhMutation(["issue", "view", "1"]), false);
  assert.equal(isGhMutation(["api", "graphql", "-f", "query=query { viewer { login } }"]), false);
  assert.equal(isGhMutation(["api", "graphql", "-f", "query=mutation { resolveReviewThread }"]), true);
  assert.equal(isGhMutation(["api", "-X", "PUT", "repos/o/r/contents/x"]), true);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-dry-"));
  const gh = fakeGh(dir);
  try {
    await withEnv({ FACTORY_DRY_RUN: "true", PATH: `${gh.bin}:${process.env.PATH}` }, () => commentOnIssue("o", "r", 5, "dry run comment"));
    assert.equal(gh.log(), "", "nothing was sent to GitHub");
    assert.ok(dryRunActions.some((a) => a.startsWith("issue comment 5")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("merge queue: the PR is handed to the queue (auto) instead of merged directly", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-mq-"));
  const gh = fakeGh(dir);
  try {
    const res = await withEnv({ PATH: `${gh.bin}:${process.env.PATH}`, FACTORY_DRY_RUN: "false" }, () => mergePullRequest("o", "r", 12, { method: "squash", deleteBranch: true, queue: true }));
    assert.deepEqual(res, { queued: true });
    assert.match(gh.log(), /pr merge 12 -R o\/r --squash --auto/);
    assert.doesNotMatch(gh.log(), /--delete-branch/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("leases: one holder per issue across processes sharing the state database", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-lease-"));
  try {
    const a = new StateStore(path.join(dir, "state.json"));
    const b = new StateStore(path.join(dir, "state.json"));
    assert.equal(a.acquireLease("o/r", 9, "host-a:1"), true);
    assert.equal(b.acquireLease("o/r", 9, "host-b:2"), false, "taken by another process");
    a.releaseLease("o/r", 9, "host-a:1");
    assert.equal(b.acquireLease("o/r", 9, "host-b:2", 200), true);
    assert.equal(a.acquireLease("o/r", 9, "host-a:1"), false, "held while its lease lasts");
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(a.acquireLease("o/r", 9, "host-a:1"), true, "an expired lease can be taken");
    a.close();
    b.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("egress allowlist: workers get the proxy settings only when it is configured", () => {
  assert.deepEqual(egressProxyArgs(""), []);
  const args = egressProxyArgs("http://egress-proxy:8888");
  assert.ok(args.includes("HTTPS_PROXY=http://egress-proxy:8888"));
  assert.ok(args.includes("NO_PROXY=localhost,127.0.0.1"));
});

test("warm pool: a pre-warmed checkout of main is used for the next issue", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-warm-"));
  try {
    git(tmp, "init", "-q", "--bare", "-b", "main", "origin.git");
    const seed = path.join(tmp, "seed");
    git(tmp, "clone", "-q", path.join(tmp, "origin.git"), seed);
    fs.writeFileSync(path.join(seed, "a.txt"), "a\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "base");
    git(seed, "push", "-q", "origin", "HEAD:main");
    const reposDir = path.join(tmp, "repos");
    const worktreesDir = path.join(tmp, "wt");
    fs.mkdirSync(reposDir);
    git(reposDir, "clone", "-q", path.join(tmp, "origin.git"), "r");
    const repoConfig = { owner: "o", name: "r", defaultBranch: "main", cloneUrl: path.join(tmp, "origin.git") };
    let installs = 0;
    const ready = await ensureWarmWorktrees({ reposDir, worktreesDir, repoConfig, count: 1, install: async () => (installs++, true) });
    assert.equal(ready.length, 1);
    assert.equal(installs, 1);
    assert.equal((await ensureWarmWorktrees({ reposDir, worktreesDir, repoConfig, count: 1, install: async () => (installs++, true) })).length, 1);
    assert.equal(installs, 1, "an up-to-date warm checkout is kept");
    const wt = await createIssueWorktree({ reposDir, worktreesDir, repoConfig, issueNumber: 5, title: "Do it" });
    assert.equal(fs.existsSync(path.join(wt.worktreePath, "a.txt")), true);
    assert.equal(fs.existsSync(ready[0]), false, "the warm checkout was moved into place");
    assert.match(git(wt.worktreePath, "rev-parse", "--abbrev-ref", "HEAD").trim(), /^factory\/issue-5-/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("evidence: the PR lists what was proven, including the flake check", () => {
  const md = formatEvidence(
    { results: [{ name: "typecheck", passed: true }, { name: "affected-test", passed: true, output: "...\nChanged tests passed 3/3 runs: packages/a/x.test.ts" }] },
    { verdict: { passed: true, criteria: [{ met: true }, { met: true }] } }
  );
  assert.match(md, /^### Evidence/);
  assert.match(md, /- \[x\] affected-test \(changed tests passed 3\/3 runs\)/);
  assert.match(md, /independent review \(Gate B\): 2\/2 criteria met/);
  const cmd = renderAffectedTestCommand(3);
  assert.match(cmd, /const REPEAT = 3;/);
  assert.match(cmd, /FLAKY: the changed tests passed once/);
});

test("checkpoints are scanned: work containing a secret is not pushed", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-cks-"));
  try {
    git(tmp, "init", "-q", "--bare", "-b", "main", "origin.git");
    const wt = path.join(tmp, "wt");
    git(tmp, "clone", "-q", path.join(tmp, "origin.git"), wt);
    fs.writeFileSync(path.join(wt, "a.txt"), "a\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "base");
    git(wt, "push", "-q", "origin", "HEAD:main");
    fs.writeFileSync(path.join(wt, "config.ts"), `export const token = "ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}";\n`);
    const res = await saveCheckpoint({ worktreePath: wt, issueNumber: 3 });
    assert.equal(res.saved, true);
    assert.equal(res.pushed, false);
    assert.equal(res.blocked, "security scan");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
