import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { mineRegressionTasks, regressionReport, runRegressionTask, selectTaskCandidates, validateRegressionTask } from "../src/regression-suite.mjs";
import { StateStore } from "../src/state.mjs";

test("only merged, non-revert PRs that change both source and tests become tasks", () => {
  const tasks = selectTaskCandidates([
    { number: 1, title: "Add sum", mergeCommit: { oid: "a" }, files: [{ path: "src/sum.js" }, { path: "src/sum.test.js" }] },
    { number: 2, title: "Docs", mergeCommit: { oid: "b" }, files: [{ path: "README.md" }] },
    { number: 3, title: 'Revert "Add sum"', mergeCommit: { oid: "c" }, files: [{ path: "src/sum.js" }, { path: "src/sum.test.js" }] },
  ]);
  assert.deepEqual(tasks.map((t) => [t.id, t.testFiles, t.sourceFiles]), [["pr-1", ["src/sum.test.js"], ["src/sum.js"]]]);
});

test("end to end: mine a merged PR, validate fail-before/pass-after, run CLIs against it, report pass@1", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vf-regress-"));
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd, stdio: "pipe" }).toString().trim();
  git(root, "init", "--bare", "-q", "-b", "main", "origin.git");
  const seed = path.join(root, "seed");
  git(root, "clone", "-q", path.join(root, "origin.git"), seed);
  git(seed, "checkout", "-q", "-b", "main");
  fs.writeFileSync(path.join(seed, "math.js"), "exports.add = (a, b) => a - b;\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "base");
  fs.writeFileSync(path.join(seed, "math.js"), "exports.add = (a, b) => a + b;\n");
  fs.writeFileSync(path.join(seed, "math.test.js"), 'if (require("./math.js").add(2, 3) !== 5) process.exit(1);\n');
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "Fix add (#12)");
  git(seed, "push", "-q", "origin", "main");
  const mergeSha = git(seed, "rev-parse", "HEAD");
  fs.mkdirSync(path.join(root, "repos"));
  git(root, "clone", "-q", path.join(root, "origin.git"), path.join(root, "repos", "demo"));

  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  // "good" fixes the bug like the original PR did; "lazy" does nothing.
  fs.writeFileSync(path.join(bin, "claude"), '#!/bin/sh\ncat >/dev/null\necho "exports.add = (a, b) => a + b;" > math.js\necho \'{"type":"result","result":"{\\"status\\":\\"completed\\"}"}\'\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "cursor-agent"), '#!/bin/sh\ncat >/dev/null\necho \'{"type":"result","result":"{\\"status\\":\\"completed\\"}"}\'\n', { mode: 0o755 });
  const prevPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${prevPath}`;
  const state = new StateStore(path.join(root, "state", "state.json"));
  const config = {
    budgets: { stepTimeoutMin: 5, rateLimitCooldownMin: 20 },
    runtime: { executionMode: "local", reposDir: path.join(root, "repos"), worktreesDir: path.join(root, "worktrees"), stateFile: path.join(root, "state", "state.json"), implementerDriver: "claude", implementerFailover: "", models: { claude: {}, cursor: {} } },
  };
  const repoConfig = { owner: "o", name: "demo", defaultBranch: "main", evalVerifyCmd: "node {files}" };
  try {
    const mined = await mineRegressionTasks({
      repoConfig,
      state,
      mergedPrs: [{ number: 12, title: "Fix add", body: "add() should sum its arguments", mergeCommit: { oid: mergeSha }, files: [{ path: "math.js" }, { path: "math.test.js" }] }],
    });
    assert.equal(mined.length, 1);
    assert.deepEqual(await validateRegressionTask({ config, repoConfig, state, task: mined[0] }), { valid: true });
    const good = await runRegressionTask({ config, repoConfig, state, task: mined[0], driver: "claude" });
    const lazy = await runRegressionTask({ config, repoConfig, state, task: mined[0], driver: "cursor" });
    assert.equal(good.passed, true);
    assert.equal(lazy.passed, false);
    const report = regressionReport(state, "o/demo");
    assert.deepEqual(report.tasks, { candidate: 0, valid: 1, invalid: 0 });
    assert.deepEqual(Object.fromEntries(report.drivers.map((d) => [d.driver, d.passAt1.rate])), { "claude (no lessons)": 100, "cursor (no lessons)": 0 }, "runs without lessons are labelled for the A/B comparison");
  } finally {
    state.close();
    process.env.PATH = prevPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
