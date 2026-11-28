import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { processSingleIssue, selectAutoUnblockCandidates } from "../src/orchestrator.mjs";
import { StateStore } from "../src/state.mjs";
import { getWorktreeRefCount } from "../src/worktree.mjs";
import { installFakeGh } from "./helpers/fake-gh.mjs";

const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require("node:fs");
if (process.env.FAKE_CLAUDE_MODE === "ratelimit") {
  fs.writeFileSync("feature.txt", "partial implementation\\n");
  process.stderr.write("Claude usage limit reached. Try again in 5 hours.\\n");
  process.exit(1);
}
const result = "\`\`\`json\\n" + JSON.stringify({ status: "blocked", summary: "Needs production credentials" }) + "\\n\`\`\`";
process.stdout.write(JSON.stringify({ type: "result", result }) + "\\n");
`;

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vf-orch-"));
  const git = (cwd, ...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd, stdio: "pipe" })
      .toString()
      .trim();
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
  const fakeGh = installFakeGh({});
  const prev = { PATH: process.env.PATH, FACTORY_AUTO_CLARIFY_ISSUES: process.env.FACTORY_AUTO_CLARIFY_ISSUES, FACTORY_TASK_BRIEF: process.env.FACTORY_TASK_BRIEF };
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  process.env.FACTORY_AUTO_CLARIFY_ISSUES = "false";
  // These tests are about the implementer's run: no research run before it (it would take the fake CLI's one answer).
  process.env.FACTORY_TASK_BRIEF = "false";

  const stateFile = path.join(root, "state", "state.json");
  const silent = { info() {}, warn() {}, error() {}, debug() {}, child() { return silent; }, fields: {} };
  return {
    root,
    mainSha: git(path.join(root, "repos", "demo"), "rev-parse", "origin/main"),
    state: new StateStore(stateFile),
    args: {
      config: {
        labels: { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" },
        budgets: { maxFixRetries: 1, maxVerifyCycles: 1, stepTimeoutMin: 5, rateLimitCooldownMin: 20 },
        runtime: {
          executionMode: "local",
          reposDir: path.join(root, "repos"),
          worktreesDir: path.join(root, "worktrees"),
          stateFile,
          implementerDriver: "claude",
          implementerFailover: "",
          models: { claude: { high: "opus", standard: "opus", fast: "opus" } },
        },
      },
      repoConfig: { owner: "o", name: "demo", defaultBranch: "main" },
      epic: null,
      issue: { number: 5, title: "Add feature", labels: ["enhancement"], body: "## Acceptance criteria\n- [ ] works" },
      logger: silent,
    },
    cleanup: () => {
      process.env.PATH = prev.PATH;
      if (prev.FACTORY_AUTO_CLARIFY_ISSUES === undefined) delete process.env.FACTORY_AUTO_CLARIFY_ISSUES;
      else process.env.FACTORY_AUTO_CLARIFY_ISSUES = prev.FACTORY_AUTO_CLARIFY_ISSUES;
      if (prev.FACTORY_TASK_BRIEF === undefined) delete process.env.FACTORY_TASK_BRIEF;
      else process.env.FACTORY_TASK_BRIEF = prev.FACTORY_TASK_BRIEF;
      delete process.env.FAKE_CLAUDE_MODE;
      fakeGh.restore();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test("a rate-limit pause keeps the issue worktree so resumed work continues from partial changes", async () => {
  const s = setup();
  process.env.FAKE_CLAUDE_MODE = "ratelimit";
  try {
    const res = await processSingleIssue({ ...s.args, state: s.state });
    assert.equal(res.status, "rate_limited");
    const wtPath = path.join(s.root, "worktrees", "demo-issue-5");
    assert.equal(fs.readFileSync(path.join(wtPath, "feature.txt"), "utf8"), "partial implementation\n");
    assert.equal(s.state.getItem("o/demo", 5).stage, "paused_rate_limit");
    assert.equal(getWorktreeRefCount(wtPath), 0, "the paused worker releases its hold");
  } finally {
    s.cleanup();
  }
});

test("a blocked item records the main commit it failed on so self-heal can retry after main advances", async () => {
  const s = setup();
  process.env.FAKE_CLAUDE_MODE = "blocked";
  try {
    const res = await processSingleIssue({ ...s.args, state: s.state });
    assert.equal(res.status, "blocked");
    const item = s.state.getItem("o/demo", 5);
    assert.equal(item.blockedBaseSha, s.mainSha);
    assert.equal(selectAutoUnblockCandidates({ repoFull: "o/demo", state: s.state, currentMainSha: s.mainSha }).length, 0);
    const advanced = selectAutoUnblockCandidates({ repoFull: "o/demo", state: s.state, currentMainSha: "f".repeat(40) });
    assert.deepEqual(advanced.map((c) => c.trigger), ["main_advanced"]);
  } finally {
    s.cleanup();
  }
});
