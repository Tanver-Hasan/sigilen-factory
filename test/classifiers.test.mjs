import assert from "node:assert/strict";
import test from "node:test";
import { isTransientError } from "../src/durable-steps.mjs";
import { attemptHistoryNote, isInfraFailure } from "../src/orchestrator.mjs";
import { reconcileAll } from "../src/reconcile.mjs";

test("a step is retried as transient only for the error's own words, not for output it quotes", () => {
  assert.equal(isTransientError(new Error("HTTP 502: Bad Gateway (https://api.github.com/graphql)")), true);
  assert.equal(isTransientError(new Error("read ECONNRESET")), true);
  assert.equal(isTransientError(Object.assign(new Error("request failed"), { code: "ETIMEDOUT" })), true);
  assert.equal(isTransientError(new Error("API rate limit exceeded for installation ID 1")), true);
  assert.equal(isTransientError(new Error("fetch failed")), true);

  // These used to send a multi-hour step round again.
  assert.equal(isTransientError(new Error("Gate A failed (affected-test):\nError: request timed out after 5000ms\n  at token.test.ts:502")), false);
  assert.equal(isTransientError(new Error("Command failed: pnpm test\nexpected 200 but got 503")), false);
  assert.equal(isTransientError(new Error("git push rejected: non-fast-forward")), false);
  assert.equal(isTransientError(new Error("the agent timed out after 240 minutes")), false, "an agent that ran out of time is not a network blip");
  assert.equal(isTransientError(new Error("test for the rate limit middleware failed")), false);
});

test("an infrastructure failure is read from the CLI's error output, not from the agent's answer", () => {
  assert.equal(isInfraFailure({ rateLimited: true }), true);
  assert.equal(isInfraFailure({ code: 1, stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock", stdout: "" }), true);
  assert.equal(isInfraFailure({ code: 127, stderr: "", stdout: "sh: 1: claude: command not found" }), true, "a run that produced almost nothing");
  const answer = `${"I implemented the endpoint and its tests. ".repeat(20)}The handler returns 401 unauthorized when the session is missing, and the console shows "login required".`;
  assert.equal(isInfraFailure({ code: 1, stderr: "", stdout: answer }), false);
});

test("the next implementer is told what earlier attempts ran into", () => {
  assert.equal(attemptHistoryNote({}), "");
  assert.equal(attemptHistoryNote({ failures: [] }), "");
  const note = attemptHistoryNote({
    failures: [
      { fp: "a", stage: "blocked", check: "", text: "Gate A failed (change-size): 1980 lines against a limit of 1200" },
      { fp: "a", stage: "blocked", check: "", text: "Gate A failed (change-size): 1980 lines against a limit of 1200" },
      { fp: "b", stage: "pr_pilot", check: "shepherd_gate_b_failed", text: "the reviewer rejected the fix" },
    ],
    fixRejections: ["18:20 UTC: Gate B rejected the fix (missing tenant scope)"],
    unblock: { rootCause: "The change bundles two slices; the second belongs in a follow-up." },
  });
  assert.match(note, /stopped 3 time\(s\)/);
  assert.match(note, /- 2× blocked: Gate A failed \(change-size\)/);
  assert.match(note, /Fixes that were not accepted:\n- 18:20 UTC: Gate B rejected the fix/);
  assert.match(note, /research agent's diagnosis: The change bundles two slices/);
  assert.match(note, /say what you did differently/);
});

test("an issue recorded as blocked without its label gets the label back, unless the owner queued it again", async () => {
  const config = { labels: { queued: "factory:queued", inProgress: "factory:in-progress", blocked: "factory:blocked", needsApproval: "factory:needs-approval" } };
  const items = { 1: { stage: "blocked" }, 2: { stage: "blocked" }, 3: { stage: "implementing" } };
  const edits = [];
  const res = await reconcileAll({
    config,
    repoConfig: { owner: "o", name: "r" },
    state: { getItem: (_repo, n) => items[n] },
    openIssues: [
      { number: 1, labels: ["factory:in-progress"] },
      { number: 2, labels: ["factory:queued"] },
      { number: 3, labels: ["factory:in-progress"] },
    ],
    editLabels: async (_o, _r, n, change) => edits.push({ n, ...change }),
  });
  assert.deepEqual(edits, [{ n: 1, add: ["factory:blocked"], remove: ["factory:in-progress"] }]);
  assert.equal(res.fixed.length, 1);
});
