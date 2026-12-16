import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { processSingleIssue } from "../src/orchestrator.mjs";
import { StateStore } from "../src/state.mjs";
import { installFakeGh } from "./helpers/fake-gh.mjs";

// Verifier: FAIL on the first review, PASS on the second. Planner: a plan that needs no owner decision.
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
let prompt = process.argv.join(" ");
try { prompt += fs.readFileSync(0, "utf8"); } catch {}
const emit = (obj) => process.stdout.write(JSON.stringify({ type: "result", result: "\`\`\`json\\n" + JSON.stringify(obj) + "\\n\`\`\`" }) + "\\n");
const counter = process.env.VF_TEST_COUNTER;
const count = (name) => { const f = path.join(counter, name); const n = (fs.existsSync(f) ? Number(fs.readFileSync(f, "utf8")) : 0) + 1; fs.writeFileSync(f, String(n)); return n; };
if (prompt.includes("Plan the fix for an independent review")) {
  count("planner");
  emit({ rootCause: "the feature lacks its fix", instances: ["feature.txt"], approach: "add fix.txt", tests: ["fix present"], threatModel: "", needsOwnerDecision: false, ownerQuestion: "" });
} else if (prompt.includes("Independent Sigilen Factory Verifier")) {
  const n = count("verifier");
  if (n === 1) emit({ verdict: "FAIL", summary: "fix missing", criteria: [{ criterion: "works", status: "FAIL", evidence: "no fix.txt" }], defects: [{ severity: "major", file: "feature.txt", issue: "fix.txt is missing" }] });
  else emit({ verdict: "PASS", summary: "All acceptance criteria met", criteria: [{ criterion: "works", status: "PASS" }], defects: [] });
} else if (prompt.includes("Sigilen Factory Implementer")) {
  count("implementer");
  fs.writeFileSync("feature.txt", "the feature\\n");
  emit({ status: "completed", summary: "Added the feature", files_changed: ["feature.txt"], tests_added: [] });
} else {
  count("fixer");
  fs.writeFileSync("fix.txt", "the fix\\n");
  emit({ status: "completed", summary: "Added the fix" });
}
`;

test("durable v3: implement, Gate A, review (FAIL), rework, review (PASS), publish; the sealed pass is not reviewed again", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vf-v3-"));
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd, stdio: "pipe" }).toString().trim();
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
  const counter = path.join(root, "counts");
  fs.mkdirSync(counter);
  const fakeGh = installFakeGh({ createdPrUrl: "https://github.com/o/demo/pull/88" });
  const prev = { PATH: process.env.PATH, VF_TEST_COUNTER: process.env.VF_TEST_COUNTER, FACTORY_AUTO_CLARIFY_ISSUES: process.env.FACTORY_AUTO_CLARIFY_ISSUES };
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  process.env.VF_TEST_COUNTER = counter;
  process.env.FACTORY_AUTO_CLARIFY_ISSUES = "false";
  const read = (name) => (fs.existsSync(path.join(counter, name)) ? Number(fs.readFileSync(path.join(counter, name), "utf8")) : 0);
  const silent = { info() {}, warn() {}, error() {}, debug() {}, child() { return silent; }, fields: {} };
  const state = new StateStore(path.join(root, "state", "state.json"));
  try {
    const args = {
      config: {
        labels: { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" },
        budgets: { maxFixRetries: 1, maxVerifyCycles: 2, stepTimeoutMin: 5, rateLimitCooldownMin: 20 },
        runtime: { executionMode: "local", reposDir: path.join(root, "repos"), worktreesDir: path.join(root, "worktrees"), stateFile: path.join(root, "state", "state.json"), implementerDriver: "claude", implementerFailover: "", verifierDriver: "claude", verifierFailover: "", models: { claude: { high: "opus", standard: "opus", fast: "opus" } } },
      },
      repoConfig: { owner: "o", name: "demo", defaultBranch: "main", gateACommands: [{ name: "feature-present", cmd: "test -f feature.txt" }] },
      epic: null,
      issue: { number: 6, title: "Add feature with fix", labels: ["enhancement"], body: "## Acceptance criteria\n- [ ] works" },
      state,
      logger: silent,
    };
    const steps = [];
    const run = async (opts) => {
      const res = await processSingleIssue({ ...args, ...opts });
      steps.push(res.status);
      return res;
    };
    await run({ stopAfter: "implemented" });
    await run({ stopAfter: "gate_a_passed" });
    const review1 = await run({ stopAfter: "gate_b_reviewed", startCycle: 1 });
    assert.equal(review1.status, "gate_b_rework", JSON.stringify(review1));
    // Re-delivered after a crash (the verdict was recorded): the step returns the recorded verdict, no second review.
    const review1Again = await processSingleIssue({ ...args, stopAfter: "gate_b_reviewed", startCycle: 1 });
    assert.equal(review1Again.status, "gate_b_rework", JSON.stringify(review1Again));
    assert.equal(read("verifier"), 1, "a re-delivered review step does not review again");
    const rework = await run({ stopAfter: "rework_done", startCycle: 1 });
    assert.equal(rework.status, "gate_a_passed", JSON.stringify(rework));
    assert.equal(rework.cycle, 2);
    const review2 = await run({ stopAfter: "gate_b_reviewed", startCycle: 2 });
    assert.equal(review2.status, "gate_b_passed", JSON.stringify(review2));
    const published = await run({ startCycle: 2 });
    assert.equal(published.status, "pr_open", JSON.stringify(published));
    // Re-delivered publish: reuses the sealed pass and the open PR.
    const publishedAgain = await processSingleIssue({ ...args, startCycle: 2 });
    assert.equal(publishedAgain.status, "pr_open", JSON.stringify(publishedAgain));
    assert.equal(publishedAgain.prNumber, published.prNumber, "the same PR is reused");
    assert.deepEqual(steps, ["implemented", "gate_a_passed", "gate_b_rework", "gate_a_passed", "gate_b_passed", "pr_open"]);
    assert.equal(read("implementer"), 1, "implemented once");
    assert.equal(read("verifier"), 2, "two reviews; publish reused the sealed pass");
    assert.equal(read("planner"), 0, "the first rework goes straight to the fixer: the planner is kept for a change the reviewer rejects again");
    assert.ok(read("fixer") >= 1, "the fixer ran");
    const wt = path.join(root, "worktrees", "demo-issue-6");
    assert.ok(fs.existsSync(path.join(wt, "fix.txt")) || state.getItem("o/demo", 6).branch, "the fix is part of the published work");
  } finally {
    state.close();
    for (const [k, v] of Object.entries(prev)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fakeGh.restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
