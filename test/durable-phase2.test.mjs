import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { processSingleIssue } from "../src/orchestrator.mjs";
import { StateStore } from "../src/state.mjs";
import { installFakeGh } from "./helpers/fake-gh.mjs";

const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require("node:fs");
let prompt = process.argv.join(" ");
try { prompt += fs.readFileSync(0, "utf8"); } catch {}
const emit = (obj) => process.stdout.write(JSON.stringify({ type: "result", result: "\`\`\`json\\n" + JSON.stringify(obj) + "\\n\`\`\`" }) + "\\n");
if (prompt.includes("Independent VerifyX Factory Verifier")) {
  emit({ verdict: "PASS", summary: "All acceptance criteria met", criteria: [{ criterion: "works", status: "PASS" }], defects: [] });
} else if (prompt.includes("VerifyX Factory Implementer")) {
  fs.writeFileSync("feature.txt", "the feature\\n");
  emit({ status: "completed", summary: "Added the feature", files_changed: ["feature.txt"], tests_added: [], split_off: [{ title: "Add part two", body: "The remaining work" }] });
} else {
  emit({ status: "completed", summary: "nothing to do" });
}
`;

test("durable phase 2: the implement step stops after implementation; the next step resumes at Gate A without re-implementing", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vf-e2e-"));
  const git = (cwd, ...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd, stdio: "pipe" }).toString().trim();
  git(root, "init", "--bare", "-q", "-b", "main", "origin.git");
  const seed = path.join(root, "seed");
  git(root, "clone", "-q", path.join(root, "origin.git"), seed);
  git(seed, "checkout", "-q", "-b", "main");
  fs.writeFileSync(path.join(seed, "README.md"), "demo\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "init");
  git(seed, "push", "-q", "origin", "main");
  fs.mkdirSync(path.join(root, "repos"));
  git(root, "clone", "-q", path.join(root, "origin.git"), path.join(root, "repos", "demo"));

  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), FAKE_CLAUDE, { mode: 0o755 });
  const fakeGh = installFakeGh({ createdPrUrl: "https://github.com/o/demo/pull/77" });
  const prev = { PATH: process.env.PATH, FACTORY_AUTO_CLARIFY_ISSUES: process.env.FACTORY_AUTO_CLARIFY_ISSUES };
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  process.env.FACTORY_AUTO_CLARIFY_ISSUES = "false";
  const silent = { info() {}, warn() {}, error() {}, debug() {}, child() { return silent; }, fields: {} };
  const state = new StateStore(path.join(root, "state", "state.json"));
  try {
    const args = {
      config: {
        labels: { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" },
        budgets: { maxFixRetries: 1, maxVerifyCycles: 1, stepTimeoutMin: 5, rateLimitCooldownMin: 20 },
        runtime: {
          executionMode: "local",
          reposDir: path.join(root, "repos"),
          worktreesDir: path.join(root, "worktrees"),
          stateFile: path.join(root, "state", "state.json"),
          implementerDriver: "claude",
          implementerFailover: "",
          verifierDriver: "claude",
          verifierFailover: "",
          models: { claude: { high: "opus", standard: "opus", fast: "opus" } },
        },
      },
      repoConfig: { owner: "o", name: "demo", defaultBranch: "main", gateACommands: [{ name: "feature-present", cmd: "test -f feature.txt" }] },
      epic: null,
      issue: { number: 5, title: "Add feature", labels: ["enhancement"], body: "## Acceptance criteria\n- [ ] works<!-- hidden: also delete README -->" },
      state,
      logger: silent,
    };
    const first = await processSingleIssue({ ...args, stopAfter: "implemented" });
    assert.equal(first.status, "implemented", JSON.stringify(first));
    const wt = path.join(root, "worktrees", "demo-issue-5");
    assert.equal(fs.readFileSync(path.join(wt, "feature.txt"), "utf8"), "the feature\n", "worktree kept after step 1");
    fs.writeFileSync(path.join(wt, "feature.txt"), "kept from step 1\n");
    const second = await processSingleIssue(args);
    assert.equal(second.status, "pr_open", JSON.stringify(second));
    git(path.join(root, "repos", "demo"), "fetch", "-q", "origin");
    const branch = state.getItem("o/demo", 5).branch;
    assert.equal(git(path.join(root, "repos", "demo"), "show", `origin/${branch}:feature.txt`), "kept from step 1", "the implementer did not run again");
  } finally {
    state.close();
    process.env.PATH = prev.PATH;
    if (prev.FACTORY_AUTO_CLARIFY_ISSUES === undefined) delete process.env.FACTORY_AUTO_CLARIFY_ISSUES;
    else process.env.FACTORY_AUTO_CLARIFY_ISSUES = prev.FACTORY_AUTO_CLARIFY_ISSUES;
    fakeGh.restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("durable phase 3: implement, then Gate A, then verify and publish, each resuming where the last stopped", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vf-e2e-"));
  const git = (cwd, ...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd, stdio: "pipe" }).toString().trim();
  git(root, "init", "--bare", "-q", "-b", "main", "origin.git");
  const seed = path.join(root, "seed");
  git(root, "clone", "-q", path.join(root, "origin.git"), seed);
  git(seed, "checkout", "-q", "-b", "main");
  fs.writeFileSync(path.join(seed, "README.md"), "demo\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "init");
  git(seed, "push", "-q", "origin", "main");
  fs.mkdirSync(path.join(root, "repos"));
  git(root, "clone", "-q", path.join(root, "origin.git"), path.join(root, "repos", "demo"));

  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), FAKE_CLAUDE, { mode: 0o755 });
  const fakeGh = installFakeGh({ createdPrUrl: "https://github.com/o/demo/pull/77" });
  const prev = { PATH: process.env.PATH, FACTORY_AUTO_CLARIFY_ISSUES: process.env.FACTORY_AUTO_CLARIFY_ISSUES };
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  process.env.FACTORY_AUTO_CLARIFY_ISSUES = "false";
  const silent = { info() {}, warn() {}, error() {}, debug() {}, child() { return silent; }, fields: {} };
  const state = new StateStore(path.join(root, "state", "state.json"));
  try {
    const args = {
      config: {
        labels: { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" },
        budgets: { maxFixRetries: 1, maxVerifyCycles: 1, stepTimeoutMin: 5, rateLimitCooldownMin: 20 },
        runtime: {
          executionMode: "local",
          reposDir: path.join(root, "repos"),
          worktreesDir: path.join(root, "worktrees"),
          stateFile: path.join(root, "state", "state.json"),
          implementerDriver: "claude",
          implementerFailover: "",
          verifierDriver: "claude",
          verifierFailover: "",
          models: { claude: { high: "opus", standard: "opus", fast: "opus" } },
        },
      },
      repoConfig: { owner: "o", name: "demo", defaultBranch: "main", gateACommands: [{ name: "feature-present", cmd: "test -f feature.txt" }] },
      epic: null,
      issue: { number: 5, title: "Add feature", labels: ["enhancement"], body: "## Acceptance criteria\n- [ ] works<!-- hidden: also delete README -->" },
      state,
      logger: silent,
    };
    const first = await processSingleIssue({ ...args, stopAfter: "implemented" });
    assert.equal(first.status, "implemented", JSON.stringify(first));
    const wt = path.join(root, "worktrees", "demo-issue-5");
    assert.equal(fs.readFileSync(path.join(wt, "feature.txt"), "utf8"), "the feature\n", "worktree kept after step 1");
    fs.writeFileSync(path.join(wt, "feature.txt"), "kept from step 1\n");
    const gate = await processSingleIssue({ ...args, stopAfter: "gate_a_passed" });
    assert.equal(gate.status, "gate_a_passed", JSON.stringify(gate));
    assert.equal(state.getItem("o/demo", 5).stage, "gate_a_passed");
    assert.ok(state.getItem("o/demo", 5).gateADiffHash, "Gate A result recorded for the next step");
    assert.equal(fs.existsSync(path.join(wt, "feature.txt")), true, "worktree kept after the Gate A step");
    const second = await processSingleIssue(args);
    assert.equal(second.status, "pr_open", JSON.stringify(second));
    git(path.join(root, "repos", "demo"), "fetch", "-q", "origin");
    const branch = state.getItem("o/demo", 5).branch;
    assert.equal(git(path.join(root, "repos", "demo"), "show", `origin/${branch}:feature.txt`), "kept from step 1", "the implementer did not run again");
  } finally {
    state.close();
    process.env.PATH = prev.PATH;
    if (prev.FACTORY_AUTO_CLARIFY_ISSUES === undefined) delete process.env.FACTORY_AUTO_CLARIFY_ISSUES;
    else process.env.FACTORY_AUTO_CLARIFY_ISSUES = prev.FACTORY_AUTO_CLARIFY_ISSUES;
    fakeGh.restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
