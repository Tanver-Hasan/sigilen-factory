import assert from "node:assert/strict";
import test from "node:test";
import { extractFinalJson, validateVerifierVerdict } from "../src/gates.mjs";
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
