import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { checkForbiddenGateFiles, evaluateMergePolicy } from "../src/policy.mjs";

const config = loadConfig();
const verifyx = config.repos.VerifyX;

test("evaluateMergePolicy auto-merges small verified documentation/P3 PR on safe paths", () => {
  const res = evaluateMergePolicy({
    mergePolicy: { ...config.mergePolicy, mode: "auto-low-risk" },
    repoConfig: verifyx,
    issueLabels: ["documentation", "priority:P3"],
    changedFiles: ["packages/docs-site/src/content/docs/guides/tokens.mdx"],
    linesChanged: 45,
    ciGreen: true,
    verifierPassed: true,
    unresolvedThreads: 0,
  });
  assert.equal(res.action, "auto_merge");
  assert.equal(res.autoMerge, true);
});

test("evaluateMergePolicy ALWAYS parks high-risk paths even when labeled P3 + documentation", () => {
  for (const sensitivePath of [
    "migrations/0099_new_table.sql",
    "packages/vault/src/keyring.ts",
    "packages/signer/src/sign.ts",
    "packages/control-plane/src/routes/tenants.ts",
    "wrangler.customer.cloudflare.toml",
    "pnpm-lock.yaml",
  ]) {
    const res = evaluateMergePolicy({
      mergePolicy: { ...config.mergePolicy, mode: "auto-low-risk" },
      repoConfig: verifyx,
      issueLabels: ["documentation", "priority:P3"],
      changedFiles: [sensitivePath],
      linesChanged: 10,
      ciGreen: true,
      verifierPassed: true,
      unresolvedThreads: 0,
    });
    assert.equal(res.action, "park_for_human", `expected park_for_human for ${sensitivePath}`);
    assert.equal(res.autoMerge, false);
  }
});

test("evaluateMergePolicy waits when CI, verifier, or review threads are incomplete", () => {
  const res = evaluateMergePolicy({
    mergePolicy: { ...config.mergePolicy, mode: "auto-low-risk" },
    repoConfig: verifyx,
    issueLabels: ["documentation", "priority:P3"],
    changedFiles: ["docs/guide.md"],
    linesChanged: 20,
    ciGreen: true,
    verifierPassed: true,
    unresolvedThreads: 1,
  });
  assert.equal(res.action, "wait");
});

test("evaluateMergePolicy waits until Devin review has no comments", () => {
  const res = evaluateMergePolicy({
    mergePolicy: { ...config.mergePolicy, mode: "auto-all-verified" },
    repoConfig: verifyx,
    issueLabels: ["documentation", "priority:P3"],
    changedFiles: ["docs/guide.md"],
    linesChanged: 10,
    ciGreen: true,
    verifierPassed: true,
    unresolvedThreads: 0,
    devinReviewClear: false,
  });
  assert.equal(res.action, "wait");
  assert.ok(res.reasons.includes("devin_review_not_clear"));
});

test("evaluateMergePolicy respects human-only mode", () => {
  const res = evaluateMergePolicy({
    mergePolicy: { ...config.mergePolicy, mode: "human-only" },
    repoConfig: verifyx,
    issueLabels: ["documentation", "priority:P3"],
    changedFiles: ["docs/guide.md"],
    linesChanged: 10,
    ciGreen: true,
    verifierPassed: true,
    unresolvedThreads: 0,
  });
  assert.equal(res.action, "park_for_human");
});

test("checkForbiddenGateFiles blocks weakening CI/baseline files unless ci/tooling labeled", () => {
  const blocked = checkForbiddenGateFiles({
    repoConfig: verifyx,
    issueLabels: ["priority:P2"],
    changedFiles: ["packages/server/src/app.ts", "scripts/ci-audit-baseline.json"],
  });
  assert.equal(blocked.ok, false);
  assert.deepEqual(blocked.violations, ["scripts/ci-audit-baseline.json"]);

  const allowed = checkForbiddenGateFiles({
    repoConfig: verifyx,
    issueLabels: ["ci"],
    changedFiles: ["scripts/ci-audit-baseline.json"],
  });
  assert.equal(allowed.ok, true);
});
