import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { classifyQuestion, decideAutomatically, learnedDecision, recentAutomaticDecisions, recordOwnerDecision, runAutonomyPass } from "../src/autonomy.mjs";

test("autonomy policy: learned decisions, a reversible default after a timeout, and kinds that always ask", async () => {
  assert.equal(classifyQuestion("Should we switch the signing algorithm to Ed25519?"), "crypto");
  assert.equal(classifyQuestion("This needs a new dependency (pnpm add zod-to-json)"), "dependency");
  assert.equal(classifyQuestion("Which option for the empty state copy?"), "scope");
  assert.equal(classifyQuestion("The test fixture conflicts with the migration list"), "technical");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-auto-"));
  const stateFile = path.join(dir, "state.json");
  try {
    const repo = "o/r";
    for (const issue of [1, 2]) recordOwnerDecision(stateFile, { repo, issue, category: "technical", decision: "approve" });
    assert.equal(learnedDecision(stateFile, { repo, category: "technical" }), null, "two agreeing answers are not enough");
    recordOwnerDecision(stateFile, { repo, issue: 3, category: "technical", decision: "approve" });
    assert.equal(learnedDecision(stateFile, { repo, category: "technical" }), "approve");
    recordOwnerDecision(stateFile, { repo, issue: 4, category: "technical", decision: "defer" });
    assert.equal(learnedDecision(stateFile, { repo, category: "technical" }), null, "a disagreeing answer stops the learning");
    const policy = { learnFromDecisions: true, learnMinAgreeing: 3, decisionTimeoutHours: 72, timeoutAction: "defer", alwaysAsk: ["crypto", "scope"] };
    assert.equal(decideAutomatically({ entry: { title: "Change signing algorithm", detail: "crypto", ageDays: 30 }, policy, stateFile, repo }).action, null, "crypto always waits");
    assert.equal(decideAutomatically({ entry: { title: "Fixture conflict", detail: "", ageDays: 4 }, policy, stateFile, repo }).action, "defer", "96 h without an answer: deferred");
    assert.equal(decideAutomatically({ entry: { title: "Fixture conflict", detail: "", ageDays: 1 }, policy, stateFile, repo }).action, null);
    const calls = [];
    const api = { editIssueLabels: async (...a) => calls.push(["labels", a[2], a[3]]), commentOnIssue: async (...a) => calls.push(["comment", a[2], a[3]]) };
    const config = { runtime: { stateFile }, labels: { queued: "factory:queued", needsApproval: "needs-owner-approval" } };
    const applied = await runAutonomyPass({ config, repoConfig: { owner: "o", name: "r", autonomy: { alwaysAsk: ["crypto"] } }, entries: [{ kind: "decision", issue: 9, title: "Fixture conflict", detail: "", ageDays: 5 }, { kind: "ready", issue: 10 }], api });
    assert.deepEqual(applied, [{ issue: 9, action: "defer", category: "technical" }]);
    assert.deepEqual(calls[0], ["labels", 9, { add: ["deferred"], remove: ["needs-owner-approval", "factory:queued"] }]);
    assert.match(calls[1][2], /Decided automatically: defer[\s\S]*To undo: remove the `deferred` label/);
    assert.equal(recentAutomaticDecisions(stateFile).length, 1, "listed in the daily digest");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("egress allow-list: on by default for new installs, a fixed network name, and a Needs-you warning when off", async () => {
  const env = fs.readFileSync(new URL("../.env.example", import.meta.url), "utf8");
  assert.match(env, /^FACTORY_WORKER_NETWORK=factory-egress$/m);
  assert.match(env, /^FACTORY_EGRESS_PROXY=http:\/\/egress-proxy:8888$/m);
  const compose = fs.readFileSync(new URL("../docker/docker-compose.yml", import.meta.url), "utf8");
  assert.match(compose, /factory-egress:\n\s+# A fixed name[^\n]*\n\s+name: factory-egress\n\s+internal: true/);
  assert.equal(/egress-proxy:\n\s+profiles:/.test(compose), false, "the proxy starts with the stack");
  const { buildInbox } = await import("../src/ops.mjs");
  const inbox = buildInbox({ selfTest: { checks: [{ name: "egress", ok: true, warn: true, detail: "Egress allow-list is off" }] } });
  assert.deepEqual(inbox.entries.map((e) => e.kind), ["self_test"]);
});

test("self-update watches real work after an update: the update canary rolls back on factory-caused blocks", () => {
  const app = fs.readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");
  assert.match(app, /app\.get\("\/api\/metrics\/update-canary"/);
  assert.match(app, /healthy: factoryBlocks < limit/);
  const sh = fs.readFileSync(new URL("../scripts/self-update.sh", import.meta.url), "utf8");
  assert.match(sh, /update-canary\?since=\$at/);
  assert.match(sh, /grep -q '"healthy":false'/);
  const ps = fs.readFileSync(new URL("../scripts/self-update.ps1", import.meta.url), "utf8");
  assert.match(ps, /\$canary\.healthy -eq \$false/);
});
