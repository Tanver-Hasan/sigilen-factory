import assert from "node:assert/strict";
import test from "node:test";
import { cleanCiLog, fetchFailedRunLogs } from "../src/github.mjs";
import { failingTestFilesFromLog, reproduceCiFailure } from "../src/shepherd.mjs";
import { installFakeGh } from "./helpers/fake-gh.mjs";

const VERIFY_LOG = [
  "2026-11-27T10:58:01.0000000Z \u001b[32m✓\u001b[0m packages/server/src/a.test.ts (3 tests)",
  '2026-11-27T10:58:02.0000000Z {"level":"error","event":"noise","error":"simulated"}',
  "2026-11-27T10:58:03.0000000Z  FAIL  packages/server/src/lib/kv-read-cache.test.ts > KV cacheTtl allow-list (#1163) > lists every production KV read",
  "2026-11-27T10:58:03.0000000Z AssertionError: adapters/d1-branding-storage.ts:142 get BRANDING_KV_CACHE_TTL_SECONDS",
  "2026-11-27T10:58:04.0000000Z  Test Files  1 failed | 792 passed (793)",
].join("\n");

test("CI logs are read per job: a probe job without a log no longer hides the real failure", async () => {
  const fake = installFakeGh({
    ciRuns: [{ id: 7, status: "completed", conclusion: "failure", name: "CI" }],
    ciJobs: {
      7: [
        { id: 70, name: "Check free hosted runner", conclusion: "failure", steps: [] },
        { id: 71, name: "Verify / Checks", conclusion: "failure", html_url: "https://x/job/71", steps: [{ name: "Test selected packages", conclusion: "failure" }] },
        { id: 72, name: "Lint", conclusion: "failure", steps: [] },
      ],
    },
    jobLogs: { 71: VERIFY_LOG },
  });
  try {
    const text = await fetchFailedRunLogs("o", "r", "abc123");
    assert.match(text, /### Failed job: Verify \/ Checks \(step: Test selected packages\)/);
    assert.match(text, /AssertionError: adapters\/d1-branding-storage\.ts:142/);
    assert.ok(!text.includes("\u001b["), "colour codes stripped");
    assert.ok(!text.includes("Check free hosted runner"), "the runner probe is skipped");
    assert.match(text, /### Failed job: Lint[^\n]*\n\(No log is available for this job\.\)/, "missing logs are said to be missing, not passed off as a log");
  } finally {
    fake.restore();
  }
});

test("failing test files are found on failure lines of a CI log", () => {
  assert.deepEqual(failingTestFilesFromLog(cleanCiLog(VERIFY_LOG)), ["packages/server/src/lib/kv-read-cache.test.ts"]);
  assert.deepEqual(failingTestFilesFromLog("✓ packages/server/src/a.test.ts passed"), [], "passing tests are not targets");
});

test("the fixer reproduces a CI failure locally first, then the same command decides whether the fix worked", async () => {
  const calls = [];
  let failing = true;
  const runner = async ({ shellCmd }) => {
    calls.push(shellCmd);
    return failing ? { code: 1, stdout: " FAIL  packages/server/src/lib/kv-read-cache.test.ts\nAssertionError: missing allow-list entry", stderr: "" } : { code: 0, stdout: "ok", stderr: "" };
  };
  const args = { config: { runtime: {} }, repoConfig: { installCmd: "vp install", ciReproCmd: "vp test {files}" }, wt: { worktreePath: "/w", basePath: "/b" }, ciLogs: cleanCiLog(VERIFY_LOG), runner };
  const first = await reproduceCiFailure(args);
  assert.equal(first.reproduced, true);
  assert.equal(first.command, "vp test 'packages/server/src/lib/kv-read-cache.test.ts'");
  assert.match(first.summary, /AssertionError: missing allow-list entry/);
  assert.equal(calls[0], "(vp install) && vp test 'packages/server/src/lib/kv-read-cache.test.ts'");
  failing = false;
  const after = await reproduceCiFailure({ ...args, files: first.files });
  assert.equal(after.reproduced, false, "the fix made the reproduced failure pass");
  const none = await reproduceCiFailure({ ...args, ciLogs: "Error: lint failed" });
  assert.equal(none.command, "", "no failing test file named: nothing to reproduce");
});
