import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { previousReviewSection, runGateA } from "../src/gates.mjs";
import { fixerTierFor, gateAFailureDetails } from "../src/orchestrator.mjs";

// Runs the script Gate A generates, for real, in a temporary directory (no container).
const realRunner = (dir) => async ({ shellCmd, onStdoutLine }) => {
  const res = spawnSync("bash", ["-c", shellCmd], { cwd: dir, encoding: "utf8" });
  for (const line of String(res.stdout || "").split("\n")) onStdoutLine?.(line);
  return { code: res.status ?? 1, stdout: res.stdout || "", stderr: res.stderr || "", durationMs: 1 };
};
const gate = (dir, gateACommands) =>
  runGateA({
    config: { runtime: {} },
    repoConfig: { owner: "o", name: "r", semgrep: false, gateACommands },
    issue: { number: 1, labels: [] },
    worktreePath: dir,
    baseRepoPath: dir,
    changedFiles: ["a.ts"],
    sandboxRunner: realRunner(dir),
  });

test("Gate A runs every check and reports all failures; the slow CI-parity checks run only on a green tree", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-gate-"));
  try {
    const failing = await gate(dir, [
      { name: "lint", cmd: "echo 'lint: unused variable x'; exit 1" },
      { name: "typecheck", cmd: "echo 'TS2322 in a.ts'; exit 2" },
      { name: "unit", cmd: "echo unit ok" },
      { name: "ci-test", final: true, cmd: "echo FULL SUITE; touch ran-final" },
    ]);
    assert.equal(failing.passed, false);
    assert.deepEqual(failing.results.map((r) => [r.name, r.passed]), [["lint", false], ["typecheck", false], ["unit", true]], "the check after two failures still ran, and both failures are reported");
    assert.match(failing.results[0].output, /unused variable x/);
    assert.match(failing.results[1].output, /TS2322/);
    assert.equal(fs.existsSync(path.join(dir, "ran-final")), false, "the full CI run is not spent on a tree that already fails");

    const green = await gate(dir, [
      { name: "lint", cmd: "echo ok" },
      { name: "ci-test", final: true, cmd: "echo FULL SUITE; touch ran-final" },
    ]);
    assert.equal(green.passed, true);
    assert.deepEqual(green.results.map((r) => r.name), ["lint", "ci-test"]);
    assert.equal(fs.existsSync(path.join(dir, "ran-final")), true);

    const finalFails = await gate(dir, [
      { name: "lint", cmd: "echo ok" },
      { name: "ci-test", final: true, cmd: "echo 'FAIL other.test.ts > keeps the tenant scope'; exit 1" },
    ]);
    assert.equal(finalFails.passed, false, "a break elsewhere in the package is caught here, not in CI");
    assert.match(finalFails.results.find((r) => r.name === "ci-test").output, /keeps the tenant scope/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("one fixer gets every failing check, at the effort of the hardest", () => {
  const failed = [
    { name: "lint", passed: false, output: "lint: unused variable x" },
    { name: "affected-test", passed: false, output: "FAIL token.test.ts" },
  ];
  const text = gateAFailureDetails(failed, (s) => `hint for ${s.name}`);
  assert.match(text, /^2 checks fail\. Fix all of them in this one pass:/);
  assert.match(text, /### Failing check: lint\n\nlint: unused variable x\n\nhint for lint/);
  assert.match(text, /### Failing check: affected-test\n\nFAIL token\.test\.ts/);
  assert.equal(gateAFailureDetails([failed[0]]), "lint: unused variable x", "a single failure reads as before");
  assert.equal(gateAFailureDetails([]), "Unknown Gate A failure");

  assert.equal(fixerTierFor(failed[0], "standard"), "fast");
  assert.equal(fixerTierFor(failed, "standard"), "standard", "a test failure among them needs judgment");
  assert.equal(fixerTierFor([failed[0], { name: "format-check" }], "high"), "fast");
  assert.equal(fixerTierFor(failed, "high"), "high");
});

test("a re-review is told what the earlier review found and what counts as a reason to fail now", () => {
  assert.equal(previousReviewSection(null), "");
  assert.equal(previousReviewSection({ defects: [] }), "");
  const text = previousReviewSection({
    summary: "two defects",
    defects: [
      { severity: "major", file: "packages/server/src/a.ts", line: 42, issue: "The delete is not scoped by tenant id." },
      { severity: "minor", issue: "No test for the empty list." },
    ],
  });
  assert.match(text, /## Earlier Review Of This Change/);
  assert.match(text, /1\. \[major\] packages\/server\/src\/a\.ts:42 — The delete is not scoped by tenant id\./);
  assert.match(text, /2\. \[minor\] No test for the empty list\./);
  assert.match(text, /state whether it is fixed/);
  assert.match(text, /only when it is major/);
});
