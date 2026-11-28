import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { uiCoverageGap } from "../src/gates.mjs";
import { implementerChainWithout } from "../src/orchestrator.mjs";
import { findUnwiredExports } from "../src/wiring-check.mjs";

test("#1100/#1094: after a loop, the CLI that looped is skipped for that issue (unless it is the only one)", () => {
  const rt = { implementerDriver: "cursor", implementerFailover: "claude,antigravity,devin" };
  assert.deepEqual(implementerChainWithout(rt, ["cursor"]), { implementerDriver: "claude", implementerFailover: "antigravity,devin" });
  assert.deepEqual(implementerChainWithout({ implementerDriver: "cursor", implementerFailover: "" }, ["cursor"]), { implementerDriver: "cursor", implementerFailover: "" });
  const src = fs.readFileSync(new URL("../src/orchestrator.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(loopDrivers\.length < 2\) \{/, "re-queued until loops on two different CLIs");
});

test("#1212: criteria that describe console screens with no UI package changed are sent back before Gate B", () => {
  const body = "Summary\n\n## Acceptance criteria\n- An entitled admin creates an organization from the API and the console.\n- Flag off: the nav entry is hidden.\n\n## Notes\nscreen readers n/a";
  const ui = ["packages/dashboard", "packages/super-admin", "packages/ui"];
  assert.equal(uiCoverageGap({ issueBody: body, changedFiles: ["packages/management/src/routes/organizations.ts"], uiPackages: ui }), true);
  assert.equal(uiCoverageGap({ issueBody: body, changedFiles: ["packages/management/src/routes/organizations.ts", "packages/dashboard/src/pages/Orgs.tsx"], uiPackages: ui }), false);
  assert.equal(uiCoverageGap({ issueBody: "## Acceptance criteria\n- Writes stay on the primary.", changedFiles: ["packages/server/src/x.ts"], uiPackages: ui }), false, "no UI in the criteria");
  assert.equal(uiCoverageGap({ issueBody: body, changedFiles: [], uiPackages: [] }), false, "repo without UI packages");
});

test("#1042: a test-only helper in production source is reported as 'move it next to the tests'; *.test-support files count as tests", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-wire3-"));
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir, stdio: "pipe" }).toString();
  try {
    git("init", "-q");
    fs.mkdirSync(path.join(dir, "packages/super-admin/src/lib"), { recursive: true });
    fs.writeFileSync(path.join(dir, "packages/super-admin/src/lib/react-type-resolution.tsx"), "export const iconAcceptsClassName = true;\n");
    fs.writeFileSync(path.join(dir, "packages/super-admin/src/lib/react-type-resolution.test.ts"), "import { iconAcceptsClassName } from './react-type-resolution';\nvoid iconAcceptsClassName;\n");
    fs.writeFileSync(path.join(dir, "packages/super-admin/src/lib/db.test-support.ts"), "export function makeDb() { return {}; }\n");
    const diff = ["+++ b/packages/super-admin/src/lib/react-type-resolution.tsx", "+export const iconAcceptsClassName = true;", "+++ b/packages/super-admin/src/lib/db.test-support.ts", "+export function makeDb() { return {}; }"].join("\n");
    const found = await findUnwiredExports({ worktreePath: dir, diff });
    assert.deepEqual(found.map((f) => [f.name, Boolean(f.testOnly)]), [["iconAcceptsClassName", true]], "test-support exports are not checked");
    assert.match(found[0].detail, /move it into a test-support file next to the tests \(e\.g\. react-type-resolution\.test-support\.tsx\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pre-checks use fix retries, not Gate B cycles; a deferral clears the blocked label", () => {
  const src = fs.readFileSync(new URL("../src/orchestrator.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(deterministicPrecheck && precheckFixes < \(config\.budgets\.maxFixRetries \|\| 3\)\) \{\s+precheckFixes \+= 1;\s+verifyCycle -= 1;/);
  const coord = fs.readFileSync(new URL("../src/coordinator.mjs", import.meta.url), "utf8");
  assert.match(coord, /add: \["deferred"\], remove: \[labels\.needsApproval, labels\.queued, labels\.blocked\]/);
});
