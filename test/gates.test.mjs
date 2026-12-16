import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  extractFailureSummary,
  extractFinalJson,
  generatedFilesRegenCommands,
  runGateA,
  validateVerifierVerdict,
} from "../src/gates.mjs";
import { summarizeCiRollup } from "../src/shepherd.mjs";

test("extractFinalJson extracts last fenced JSON block and fails closed on invalid text", () => {
  const out = `
Checked files.
\`\`\`json
{"draft": true}
\`\`\`
Final verdict:
\`\`\`json
{"verdict": "PASS", "summary": "All good", "criteria": [], "defects": []}
\`\`\`
`;
  assert.deepEqual(extractFinalJson(out), {
    verdict: "PASS",
    summary: "All good",
    criteria: [],
    defects: [],
  });
  assert.equal(extractFinalJson("No JSON here"), null);
});

test("validateVerifierVerdict fails closed if any criterion failed or major/blocker defect exists", () => {
  const sneakyPass = validateVerifierVerdict({
    verdict: "PASS",
    summary: "Mostly ok",
    criteria: [{ criterion: "Tests pass", status: "FAIL", evidence: "Missing negative test" }],
    defects: [],
  });
  assert.equal(sneakyPass.verdict, "FAIL");

  const majorDefect = validateVerifierVerdict({
    verdict: "PASS",
    summary: "One major bug",
    criteria: [{ criterion: "Works", status: "PASS", evidence: "ok" }],
    defects: [{ severity: "major", file: "a.ts", line: 10, issue: "Missing auth check" }],
  });
  assert.equal(majorDefect.verdict, "FAIL");

  const cleanPass = validateVerifierVerdict({
    verdict: "PASS",
    summary: "Verified",
    criteria: [{ criterion: "Works", status: "PASS", evidence: "a.ts:10" }],
    defects: [{ severity: "minor", file: "a.ts", line: 12, issue: "Minor comment nit" }],
  });
  assert.equal(cleanPass.verdict, "PASS");

  assert.equal(validateVerifierVerdict(null).verdict, "FAIL");
});

test("summarizeCiRollup detects pending, missing required check, failure, and success", () => {
  const makePr = (rollupState, contexts) => ({
    commits: { nodes: [{ commit: { statusCheckRollup: { state: rollupState, contexts: { nodes: contexts } } } }] },
  });

  assert.equal(
    summarizeCiRollup(
      makePr("SUCCESS", [{ name: "Verify / Checks", status: "COMPLETED", conclusion: "SUCCESS" }]),
      ["Verify / Checks"]
    ).state,
    "SUCCESS"
  );

  assert.equal(
    summarizeCiRollup(
      makePr("SUCCESS", [{ name: "Other", status: "COMPLETED", conclusion: "SUCCESS" }]),
      ["Verify / Checks"]
    ).state,
    "PENDING"
  );

  const failed = summarizeCiRollup(
    makePr("FAILURE", [{ name: "Verify / Checks", status: "COMPLETED", conclusion: "FAILURE" }]),
    ["Verify / Checks"]
  );
  assert.equal(failed.state, "FAILURE");
  assert.equal(failed.failedChecks.length, 1);
});

test("extractFailureSummary surfaces FAIL/AssertionError/timeout lines above verbose JSON app logs", () => {
  const noisy = Array.from({ length: 120 }, (_, i) =>
    JSON.stringify({ level: "warn", time: 1795735544000 + i, msg: `noisy route log ${i}` })
  ).join("\n");
  const raw = [
    "FAIL packages/management/src/routes.test.ts > SCIM route > returns 200",
    "AssertionError: expected 500 to be 200",
    noisy,
    "ERROR: Gate A check 'affected-test' timed out after 300s",
  ].join("\n");
  const summary = extractFailureSummary(raw, 1500);
  assert.match(summary, /=== EXTRACTED FAILURE SUMMARY ===/);
  assert.match(summary, /FAIL packages\/management\/src\/routes\.test\.ts/);
  assert.match(summary, /AssertionError: expected 500 to be 200/);
  assert.match(summary, /timed out after 300s/);
  assert.ok(!summary.includes("noisy route log 50"));
});

test("extractFailureSummary keeps the last failing test when earlier FAIL lines are stderr", () => {
  const early = Array.from(
    { length: 8 },
    (_, i) => `FAIL packages/control-plane/src/noise-${i}.test.ts > logs expected stderr`
  );
  const raw = [
    ...early,
    "expected stderr from the handler, not an assertion",
    "FAIL packages/management/src/lib/tenant-event-log.test.ts > recordTenantEvent > does not block",
    "AssertionError: expected true to be false",
    " Test Files  1 failed | 12 passed (13)",
    "      Tests  1 failed | 40 passed (41)",
  ].join("\n");
  const summary = extractFailureSummary(raw, 2500);
  assert.match(summary, /tenant-event-log\.test\.ts/);
  assert.match(summary, /expected true to be false/);
  assert.equal(summary.includes("noise-0.test.ts"), false);
  assert.ok(summary.indexOf("tenant-event-log.test.ts") < summary.indexOf("EXTRACTED FAILURE SUMMARY"));
});

test("worker image, sandbox, and Sigilen Gate A commands enforce git safe.directory='*'", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const dockerfile = fs.readFileSync(path.join(root, "docker/Dockerfile.worker"), "utf8");
  const sandbox = fs.readFileSync(path.join(root, "src/drivers/sandbox.mjs"), "utf8");
  const gates = fs.readFileSync(path.join(root, "src/gates.mjs"), "utf8");
  const repos = JSON.parse(fs.readFileSync(path.join(root, "config/repos.json"), "utf8"));

  assert.match(dockerfile, /git config --system --add safe\.directory '\*'/);
  assert.match(sandbox, /GIT_CONFIG_KEY_0=safe\.directory/);
  assert.match(gates, /GIT_CONFIG_KEY_0=safe\.directory/);
  assert.match(repos.repos.Sigilen.gateAPrepareCmd, /safe\.directory=\*/);
});

test("generatedFilesRegenCommands (#457): pulls commands from repo generatedFiles", () => {
  assert.deepEqual(generatedFilesRegenCommands(null), []);
  assert.deepEqual(generatedFilesRegenCommands({}), []);
  assert.deepEqual(
    generatedFilesRegenCommands({
      generatedFiles: [
        { path: "a.generated.ts", command: "node gen-a.mjs" },
        { path: "b.generated.ts", cmd: "node gen-b.mjs" },
        { path: "skip.generated.ts" },
      ],
    }),
    ["node gen-a.mjs", "node gen-b.mjs"]
  );
  const repos = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../config/repos.json"), "utf8"));
  assert.deepEqual(generatedFilesRegenCommands(repos.repos.Sigilen), [
    "node scripts/generate-tenant-migrations.mjs",
  ]);
});

test("Gate A (#457): regenerates generatedFiles before prepare/checks", async () => {
  let script = "";
  const result = await runGateA({
    config: { runtime: { stateFile: path.join(os.tmpdir(), "vf-gate-a-codegen-state.json") } },
    repoConfig: {
      owner: "o",
      name: "r",
      defaultBranch: "main",
      generatedFiles: [{ path: "bundle.generated.ts", command: "node scripts/generate-tenant-migrations.mjs" }],
      gateAPrepareCmd: "echo prepare",
      gateACommands: [{ name: "noop", cmd: "true", timeoutSec: 30 }],
    },
    issue: { number: 457, labels: [], title: "poppy" },
    worktreePath: os.tmpdir(),
    changedFiles: ["migrations/0242_poppy_settings.sql"],
    logger: { info() {}, warn() {}, child: () => ({ info() {}, warn() {} }) },
    sandboxRunner: async ({ shellCmd }) => {
      script = String(shellCmd || "");
      return {
        code: 0,
        stdout: [
          "@@GATE_START:gate-a-codegen@@",
          "@@GATE_DONE:gate-a-codegen:0:1@@",
          "@@GATE_START:gate-a-prepare@@",
          "@@GATE_DONE:gate-a-prepare:0:1@@",
          "@@GATE_START:noop@@",
          "@@GATE_DONE:noop:0:1@@",
        ].join("\n"),
        stderr: "",
      };
    },
  });
  assert.equal(result.passed, true);
  assert.match(script, /@@GATE_START:gate-a-codegen@@/);
  // The generator command is base64-wrapped in the Gate A script (same as other checks).
  const regenB64 = Buffer.from("node scripts/generate-tenant-migrations.mjs", "utf8").toString("base64");
  assert.ok(script.includes(regenB64), "Gate A script must embed the tenant-migrations generator");
  const codegenAt = script.indexOf("gate-a-codegen");
  const prepareAt = script.indexOf("gate-a-prepare");
  assert.ok(codegenAt >= 0 && prepareAt > codegenAt, "codegen must run before prepare");
});
