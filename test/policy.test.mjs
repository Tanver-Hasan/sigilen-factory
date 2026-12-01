import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { checkForbiddenGateFiles, effectiveMergePolicy, evaluateMergePolicy, matchesRiskPath } from "../src/policy.mjs";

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
    "packages/control-plane/migrations/0063_new_column.sql",
    "packages/control-plane/wrangler.customer.cloudflare.toml",
    "packages/agent-core/src/worker.ts",
    "wrangler.customer.cloudflare.toml",
    "infra/aws/kms.tf",
    ".github/workflows/deploy.yml",
    "pnpm-lock.yaml",
    "package.json",
    "docs/SECURITY.md",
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

test("VerifyX graduated autonomy: a verified change to the core packages merges itself; risky labels, paths and sizes park", () => {
  // VerifyX runs auto-all-verified for now; its graduated settings stay in config for when the mode goes back.
  const policy = { ...effectiveMergePolicy(config.mergePolicy, verifyx), mode: "auto-verified" };
  const core = [
    "packages/server/src/handlers/token.ts",
    "packages/server/src/handlers/token.test.ts",
    "packages/management/src/routes/users.ts",
    "packages/control-plane/src/routes/tenants.ts",
    "docs/security/threat-model/threats.json",
    "docs/security/threat-model/REGISTER.md",
  ];
  const decide = (over = {}) =>
    evaluateMergePolicy({ mergePolicy: policy, repoConfig: verifyx, issueLabels: ["priority:P2", "control-plane", "rbac"], changedFiles: core, linesChanged: 300, ciGreen: true, verifierPassed: true, unresolvedThreads: 0, ...over });
  assert.equal(decide().action, "auto_merge", "server, management, control-plane and the threat register no longer need a human");
  for (const label of ["security", "priority:P0", "priority:P1", "vault", "signer", "needs-owner-approval"]) {
    const d = decide({ issueLabels: ["priority:P2", label] });
    assert.equal(d.action, "park_for_human", label);
    assert.ok(d.reasons.some((r) => r.startsWith("high_risk_labels:")), label);
  }
  for (const file of ["migrations/0251_x.sql", "packages/control-plane/migrations/0063_x.sql", "packages/control-plane/wrangler.operator.cloudflare.toml", "packages/vault/src/kms.ts", "packages/signer/src/sign.ts", "infra/main.tf", ".github/workflows/verify.yml", "pnpm-lock.yaml", "package.json"]) {
    const d = decide({ changedFiles: [...core, file] });
    assert.equal(d.action, "park_for_human", file);
    assert.ok(d.reasons.some((r) => r.startsWith("high_risk_paths:")), file);
  }
  assert.equal(decide({ linesChanged: 801 }).action, "park_for_human", "diff over the size cap");
  assert.equal(decide({ unresolvedThreads: 1 }).action, "wait", "open review threads still wait");
});

test("risk entries: path prefixes, and **/x for a segment anywhere; a repo's mergePolicy overrides the global one", () => {
  assert.equal(matchesRiskPath("migrations/0001.sql", "**/migrations/"), true);
  assert.equal(matchesRiskPath("packages/control-plane/migrations/0001.sql", "**/migrations/"), true);
  assert.equal(matchesRiskPath("packages/server/src/lib/tenant-migrations.ts", "**/migrations/"), false);
  assert.equal(matchesRiskPath("wrangler.toml", "**/wrangler"), true);
  assert.equal(matchesRiskPath("packages/control-plane/wrangler.customer.cloudflare.toml", "**/wrangler"), true);
  assert.equal(matchesRiskPath("packages/server/src/app.ts", "packages/server/"), true);
  const merged = effectiveMergePolicy({ mode: "auto-verified", mergeMethod: "squash", requireHumanLabels: ["a", "b"] }, { mergePolicy: { requireHumanLabels: ["a"] } });
  assert.deepEqual(merged, { mode: "auto-verified", mergeMethod: "squash", requireHumanLabels: ["a"] });
  assert.deepEqual(effectiveMergePolicy({ mode: "human-only" }, {}), { mode: "human-only" });
});

test("for now every clean, verified PR merges itself in every repo; FACTORY_MERGE_POLICY=human-only still stops all", () => {
  for (const [name, repo] of Object.entries(config.repos)) {
    // Even when the environment's mode is the old auto-low-risk default, the repository's mode wins.
    assert.equal(effectiveMergePolicy({ ...config.mergePolicy, mode: "auto-low-risk", envMode: "auto-low-risk" }, repo).mode, "auto-all-verified", name);
    assert.equal(effectiveMergePolicy({ ...config.mergePolicy, mode: "human-only", envMode: "human-only" }, repo).mode, "human-only", `${name}: emergency stop`);
  }
  const policy = effectiveMergePolicy(config.mergePolicy, verifyx);
  const risky = { mergePolicy: policy, repoConfig: verifyx, issueLabels: ["security", "priority:P0", "vault"], changedFiles: ["migrations/0251_x.sql", "packages/vault/src/kms.ts", ".github/workflows/deploy.yml", "pnpm-lock.yaml"], linesChanged: 5000, ciGreen: true, verifierPassed: true, unresolvedThreads: 0 };
  assert.equal(evaluateMergePolicy(risky).action, "auto_merge", "labels, paths and size no longer stop a verified PR");
  assert.equal(evaluateMergePolicy({ ...risky, ciGreen: false }).action, "wait", "CI must be green");
  assert.equal(evaluateMergePolicy({ ...risky, verifierPassed: false }).action, "wait", "Gate B must have passed");
  assert.equal(evaluateMergePolicy({ ...risky, unresolvedThreads: 2 }).action, "wait", "every review thread must be resolved");
  assert.equal(evaluateMergePolicy({ ...risky, issueLabels: ["needs-owner-approval"] }).action, "park_for_human", "owner-approval issues still park");
});
