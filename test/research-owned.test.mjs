import assert from "node:assert/strict";
import test from "node:test";
import { researchOwnedViolations, runGateA } from "../src/gates.mjs";
import { isResearchTask, planBacklog } from "../src/scheduler.mjs";

const LABELS = { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" };
const VX = { owner: "o", name: "VerifyX", researchOwnedPaths: { paths: ["architecture/**"], allow: ["architecture/threat-model/**", "architecture/SECURITY_HARDENING.md"] } };

test("design / architecture issues are left to the research agents, not claimed by the coding pipeline", () => {
  assert.equal(isResearchTask({ title: "[Scale] Design: shard users of one connection" }), true);
  assert.equal(isResearchTask({ title: "Signer placement", labels: ["architecture"] }), true);
  assert.equal(isResearchTask({ title: "Add redesign of the login page" }), false);
  const { eligible, skipped } = planBacklog({
    issues: [{ number: 1, title: "[Scale] Design: shard users", state: "OPEN", labels: ["factory:queued"], body: "" }, { number: 2, title: "Fix login", state: "OPEN", labels: ["factory:queued"], body: "" }],
    issueStates: new Map(),
    labelsConfig: LABELS,
  });
  assert.deepEqual(eligible.map((e) => e.issue.number), [2]);
  assert.deepEqual(skipped.map((s) => [s.issue.number, s.reason]), [[1, "research_task"]]);
});

test("coding agents cannot change design documents; required threat-model and security updates still pass", async () => {
  assert.deepEqual(
    researchOwnedViolations(VX, ["architecture/user-database-sharding.md", "architecture/threat-model/threats.json", "architecture/SECURITY_HARDENING.md", "packages/server/src/a.ts"]),
    ["architecture/user-database-sharding.md"]
  );
  const gate = await runGateA({ config: { runtime: {} }, repoConfig: VX, issue: { number: 1, labels: [] }, worktreePath: "/w", baseRepoPath: "/w", changedFiles: ["architecture/user-database-sharding.md"], sandboxRunner: async () => ({ code: 0, stdout: "", stderr: "" }) });
  assert.equal(gate.passed, false);
  assert.equal(gate.results[0].name, "research-owned-files");
  assert.match(gate.results[0].output, /Revert your changes/);
});
