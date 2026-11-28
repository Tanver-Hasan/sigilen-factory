import assert from "node:assert/strict";
import test from "node:test";
import { extractFailureFacts, failureContext } from "../src/failure-context.mjs";

const VITEST = `
 FAIL  packages/control-plane/src/lib/tenant-wildcard-routes.test.ts > tenant wildcard > publishes the wildcard only when every platform host deploy emits its own route
AssertionError: expected [ Array(5) ] to deeply equal []
 ❯ packages/control-plane/src/lib/tenant-wildcard-routes.test.ts:166:58
    at file:///data/worktrees/VerifyX-issue-1129/[eval1]:69:4
    at ModuleJob.run (node:internal/modules/esm/module_job:569:25)
packages/server/src/lib/d1-read-policy.ts(88,7): error TS2322: Type 'string' is not assignable to type 'number'.
`;

test("failure facts are extracted with plain code: failing tests, type errors, file:line (no node internals)", () => {
  const facts = extractFailureFacts(VITEST);
  assert.equal(facts.tests.length, 1);
  assert.match(facts.tests[0], /tenant-wildcard-routes\.test\.ts > tenant wildcard > publishes the wildcard/);
  assert.deepEqual(facts.tsErrors, [["packages/server/src/lib/d1-read-policy.ts:88", "TS2322 Type 'string' is not assignable to type 'number'."]]);
  assert.ok(facts.locations.includes("packages/control-plane/src/lib/tenant-wildcard-routes.test.ts:166"));
  assert.equal(facts.locations.some((l) => l.includes("node:internal")), false);
  const block = failureContext(VITEST);
  assert.match(block, /^## Where to look/);
  assert.match(block, /Type errors:\n- packages\/server\/src\/lib\/d1-read-policy\.ts:88: TS2322/);
  assert.equal(failureContext("all good, nothing to see"), "");
});
