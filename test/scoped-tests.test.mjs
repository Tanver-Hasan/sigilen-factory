import assert from "node:assert/strict";
import test from "node:test";
import { renderAffectedTestCommand, selectScopedTestPaths } from "../src/scoped-tests.mjs";

test("selectScopedTestPaths runs the changed test file and skips dependent packages", () => {
  const paths = selectScopedTestPaths({
    changedFiles: [
      "packages/management/src/lib/tenant-event-log.ts",
      "packages/management/src/lib/tenant-event-log.test.ts",
      "packages/server/README.md",
    ],
    exists: (filePath) => filePath.endsWith("tenant-event-log.test.ts"),
  });
  assert.deepEqual(paths, ["packages/management/src/lib/tenant-event-log.test.ts"]);
});

test("selectScopedTestPaths falls back to one changed package when no colocated test exists", () => {
  const paths = selectScopedTestPaths({
    changedFiles: ["packages/management/src/lib/tenant-event-log.ts"],
    exists: () => false,
  });
  assert.deepEqual(paths, ["packages/management/src"]);
});

test("selectScopedTestPaths skips a docs-only diff", () => {
  const paths = selectScopedTestPaths({
    changedFiles: ["pnpm-lock.yaml", "docs/scaling.md"],
    exists: () => true,
  });
  assert.deepEqual(paths, []);
});

test("renderAffectedTestCommand scopes vitest to changed files with two workers", () => {
  const cmd = renderAffectedTestCommand();
  assert.match(cmd, /selectScopedTestPaths/);
  assert.match(cmd, /--maxWorkers=2/);
  assert.match(cmd, /--bail=5/);
  assert.equal(cmd.includes("testTargets"), false);
});
