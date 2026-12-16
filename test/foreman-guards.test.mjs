import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { mintInstallationToken } from "../src/github-app.mjs";
import { processSingleIssue } from "../src/orchestrator.mjs";
import { StateStore } from "../src/state.mjs";
import { senderMayQueue } from "../src/webhook.ts";
import { assertPushableBranch } from "../src/worktree.mjs";
import { installFakeGh } from "./helpers/fake-gh.mjs";

test("pushes: only the factory's own branches, never main or master", () => {
  assert.doesNotThrow(() => assertPushableBranch("factory/issue-7-add-meter"));
  for (const b of ["main", "master", "feature/x", "", "factory"]) assert.throws(() => assertPushableBranch(b), /Refusing to push/);
});

test("queue label trust: only senders who may triage (or app bots, not Dependabot) start work", async () => {
  const run = (perm) => async () => ({ code: 0, stdout: `${perm}\n` });
  assert.equal(await senderMayQueue("o/r", { login: "owner", type: "User" }, run("admin")), true);
  assert.equal(await senderMayQueue("o/r", { login: "maint", type: "User" }, run("triage")), true);
  assert.equal(await senderMayQueue("o/r", { login: "reporter", type: "User" }, run("read")), false);
  assert.equal(await senderMayQueue("o/r", { login: "sigilen-factory[bot]", type: "Bot" }, run("none")), true);
  assert.equal(await senderMayQueue("o/r", { login: "dependabot[bot]", type: "Bot" }, run("none")), false);
  assert.equal(await senderMayQueue("o/r", undefined, run("admin")), false);
});

test("agent tokens: minted narrowed to read permissions and the one repository", async () => {
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  let body = null;
  await mintInstallationToken({
    appId: "Iv23x",
    privateKey: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
    installationId: "9",
    repo: "Tanver-Hasan/sigilen",
    permissions: { contents: "read", issues: "read" },
    fetchImpl: async (_url, init) => ((body = JSON.parse(init.body)), { ok: true, json: async () => ({ token: "ghs_ro", expires_at: "x" }) }),
  });
  assert.deepEqual(body, { permissions: { contents: "read", issues: "read" }, repositories: ["Sigilen"] });
});

test("input guardrail: an issue containing a secret is blocked before any agent sees it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-guard-"));
  const fakeGh = installFakeGh({});
  const state = new StateStore(path.join(dir, "state.json"));
  const silent = { info() {}, warn() {}, error() {}, debug() {}, child() { return silent; }, fields: {} };
  try {
    const res = await processSingleIssue({
      config: {
        labels: { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" },
        budgets: { maxFixRetries: 1, maxVerifyCycles: 1, stepTimeoutMin: 5, rateLimitCooldownMin: 20 },
        runtime: { executionMode: "local", reposDir: dir, worktreesDir: path.join(dir, "wt"), stateFile: path.join(dir, "state.json"), implementerDriver: "claude", implementerFailover: "", verifierDriver: "claude", verifierFailover: "", models: {} },
      },
      repoConfig: { owner: "o", name: "r", defaultBranch: "main", gateACommands: [] },
      epic: null,
      issue: { number: 9, title: "Fix login", labels: [], body: `Repro token: ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}` },
      state,
      logger: silent,
    });
    assert.equal(res.status, "blocked");
    assert.equal(res.reason, "secret_in_issue");
  } finally {
    state.close();
    fakeGh.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CI diagnosis: runner and network failures are re-run, code failures are not", async () => {
  const { CI_INFRA_FAILURE } = await import("../src/shepherd.mjs");
  for (const log of ["##[error]The runner has received a shutdown signal.", "Error: No space left on device", "npm ERR! code ECONNRESET", "##[error]Process completed with exit code 143."]) assert.equal(CI_INFRA_FAILURE.test(log), true, log);
  for (const log of ["AssertionError: expected 2 to equal 3", "error TS2322: Type 'string' is not assignable", "FAIL src/meter.test.ts"]) assert.equal(CI_INFRA_FAILURE.test(log), false, log);
});

test("verifier handoff: a verdict without PASS/FAIL and a criteria list is treated as malformed (next verifier), not as a failed review", () => {
  const src = fs.readFileSync(new URL("../src/gates.mjs", import.meta.url), "utf8");
  assert.match(src, /const wellFormed = \(p\) => \(p && \/\^\(PASS\|FAIL\)\$\/i\.test\(String\(p\.verdict \|\| ""\)\) && Array\.isArray\(p\.criteria\) \? p : null\);/);
});
