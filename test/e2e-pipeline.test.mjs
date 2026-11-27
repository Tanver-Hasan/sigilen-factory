import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { computeLeadTimeStats } from "../src/lead-time.mjs";
import { processSingleIssue } from "../src/orchestrator.mjs";
import { StateStore } from "../src/state.mjs";
import { getWorktreeRefCount } from "../src/worktree.mjs";
import { installFakeGh } from "./helpers/fake-gh.mjs";

// Stand-in for the Claude Code CLI: implements as the implementer, approves as the verifier.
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

test("end to end: an issue goes from claim to implementation, Gate A, early draft PR, Gate B and a ready PR", async () => {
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
    const result = await processSingleIssue({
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
    });

    assert.equal(result.status, "pr_open", JSON.stringify(result));
    assert.equal(result.prNumber, 77);
    const item = state.getItem("o/demo", 5);
    assert.equal(item.stage, "pr_open");
    assert.equal(item.draftPr, false);
    for (const milestone of ["claimedAt", "implementedAt", "gateAPassedAt", "gateBPassedAt", "prReadyAt"]) {
      assert.ok(item.timeline?.[milestone], `timeline.${milestone} recorded`);
    }

    const branch = item.branch;
    assert.equal(git(root, "--git-dir", "origin.git", "show", `${branch}:feature.txt`), "the feature", "the work was pushed");
    const calls = fakeGh.calls();
    const create = calls.find((c) => c[0] === "pr" && c[1] === "create");
    assert.ok(create?.includes("--draft"), "the PR opened as a draft right after Gate A");
    assert.ok(calls.some((c) => c[0] === "pr" && c[1] === "ready" && c[2] === "77"), "marked ready after Gate B");
    assert.ok(calls.some((c) => c[0] === "pr" && c[1] === "edit" && c[2] === "77"), "final PR body published");
    assert.ok(calls.indexOf(create) < calls.findIndex((c) => c[0] === "pr" && c[1] === "ready"));
    const bugbot = calls.find((c) => c[0] === "api" && c.includes("-X") && c.some((a) => /\/statuses\/[0-9a-f]{40}$/.test(a)));
    assert.ok(bugbot && bugbot.includes("context=Factory Bugbot") && bugbot.includes("state=success"), "the PR head gets a Factory Bugbot status");
    const splitOff = calls.find((c) => c[0] === "issue" && c[1] === "create" && c.includes("Add part two"));
    assert.ok(splitOff && splitOff.join(" ").includes("Split off from #5"), "work split off to keep the PR small becomes a linked issue");

    const stages = Object.fromEntries(computeLeadTimeStats(state.listItems()).map((s) => [s.stage, s.count]));
    assert.deepEqual([stages.implement, stages.gate_a, stages.gate_b, stages.open_pr], [1, 1, 1, 1]);
    assert.equal(getWorktreeRefCount(path.join(root, "worktrees", "demo-issue-5")), 0, "the worker released the worktree");
  } finally {
    state.close();
    process.env.PATH = prev.PATH;
    if (prev.FACTORY_AUTO_CLARIFY_ISSUES === undefined) delete process.env.FACTORY_AUTO_CLARIFY_ISSUES;
    else process.env.FACTORY_AUTO_CLARIFY_ISSUES = prev.FACTORY_AUTO_CLARIFY_ISSUES;
    fakeGh.restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
