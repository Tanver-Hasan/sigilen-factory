import assert from "node:assert/strict";
import test from "node:test";
import { getLiveAgentsSnapshot, startIssuePipeline } from "../src/drivers/stream-tracker.mjs";
import { runGateA } from "../src/gates.mjs";
import { postBugbotStatus } from "../src/project-rules.mjs";

test("the Factory Bugbot shows as its own pipeline step while its rules run", async () => {
  startIssuePipeline({ repo: "o/bb", issueNumber: 41, title: "t", tier: "standard" });
  const phases = [];
  const sandboxRunner = async ({ onStdoutLine }) => {
    const card = () => getLiveAgentsSnapshot().pipelines.find((p) => p.repo === "o/bb" && p.issueNumber === 41);
    for (const line of ["@@GATE_START:lint@@", "@@GATE_DONE:lint:0:5@@", "@@GATE_START:semgrep-rules@@"]) {
      onStdoutLine?.(line);
      phases.push(card()?.phase);
    }
    onStdoutLine?.("@@GATE_DONE:semgrep-rules:0:7@@");
    return { code: 0, stdout: "@@GATE_START:lint@@\n@@GATE_DONE:lint:0:5@@\n@@GATE_START:semgrep-rules@@\n@@GATE_DONE:semgrep-rules:0:7@@\n", stderr: "" };
  };
  await runGateA({
    config: { runtime: {} },
    repoConfig: { owner: "o", name: "bb", defaultBranch: "main", gateACommands: [{ name: "lint", cmd: "true" }] },
    issue: { number: 41, labels: [] },
    worktreePath: "/w",
    baseRepoPath: "/w",
    changedFiles: ["a.ts"],
    sandboxRunner,
  });
  assert.deepEqual(phases, ["gate_a", "gate_a", "bugbot"], "Gate A checks, then the Bugbot step");
  const card = getLiveAgentsSnapshot().pipelines.find((p) => p.repo === "o/bb" && p.issueNumber === 41);
  assert.match(card.currentStep, /Factory Bugbot: checking \d+ rules/);
});

test("the Factory Bugbot reports its result on the PR head as a GitHub status", async () => {
  const calls = [];
  const ok = await postBugbotStatus({
    repoConfig: { owner: "o", name: "VerifyX" },
    worktreePath: "/w",
    runGit: async (args) => (assert.deepEqual(args, ["-C", "/w", "rev-parse", "HEAD"]), { stdout: `${"a".repeat(40)}\n` }),
    setStatus: async (...args) => calls.push(args),
  });
  assert.equal(ok, true);
  const [owner, name, sha, status] = calls[0];
  assert.deepEqual([owner, name, sha], ["o", "VerifyX", "a".repeat(40)]);
  assert.equal(status.state, "success");
  assert.equal(status.context, "Factory Bugbot");
  assert.match(status.description, /^\d+ Semgrep rules: no new findings · \d+ project rules: none broken$/);
  assert.equal(await postBugbotStatus({ repoConfig: { owner: "o", name: "r" }, worktreePath: "/w", runGit: async () => ({ stdout: "bad" }), setStatus: async () => calls.push("x") }), false);
  assert.equal(calls.length, 1, "no status without a real commit");
});
