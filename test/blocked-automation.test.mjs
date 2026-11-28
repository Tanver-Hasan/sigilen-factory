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

test("lead time splits CI into waiting for a runner and running; the reviewer wait is capped once CI is green", async () => {
  const { computeLeadTimeStats } = await import("../src/lead-time.mjs");
  const stats = computeLeadTimeStats([{ ciTiming: { queueMs: 600_000, runMs: 1_200_000 } }, { ciTiming: { queueMs: 60_000, runMs: 900_000 } }]);
  const byStage = Object.fromEntries(stats.map((s) => [s.stage, s]));
  assert.equal(byStage.ci_queue.count, 2);
  assert.equal(byStage.ci_queue.p50Ms, 60_000);
  assert.equal(byStage.ci_run.p90Ms, 1_200_000);
  const src = fs.readFileSync(new URL("../src/shepherd.mjs", import.meta.url), "utf8");
  assert.match(src, /const limitMin = Number\(process\.env\.FACTORY_REVIEW_WAIT_MAX_MIN \?\? 30\);/);
  assert.match(src, /if \(!\(ci\.state === "SUCCESS" && limitMin > 0 && waitedMin >= limitMin\)\) \{/, "only after green CI and the time limit");
});

test("large issues: more than 8 acceptance criteria or 3 packages get a core-slice + split_off note", async () => {
  const { issueSize } = await import("../src/orchestrator.mjs");
  const many = `## Acceptance criteria\n${Array.from({ length: 9 }, (_, i) => `- [ ] criterion ${i + 1}`).join("\n")}\n\n## Notes\n- not a criterion`;
  assert.deepEqual(issueSize(many), { criteria: 9, packages: 0, large: true });
  assert.equal(issueSize("Touches packages/server, packages/management, packages/dashboard and packages/ui.\n## Acceptance criteria\n- one").large, true);
  assert.equal(issueSize("## Acceptance criteria\n- one\n- two\nIn packages/server only").large, false);
});

test("#1129: no claim when every implementer CLI is paused; a paused issue goes back to the queue", async () => {
  const { noImplementerAvailable } = await import("../src/orchestrator.mjs");
  const cooling = new Set(["claude", "antigravity", "cursor"]);
  const state = { isDriverCoolingDown: (d) => cooling.has(d) };
  const config = { runtime: { implementerDriver: "claude", implementerFailover: "antigravity,cursor" } };
  assert.equal(noImplementerAvailable(config, state), true);
  cooling.delete("cursor");
  assert.equal(noImplementerAvailable(config, state), false, "one free CLI is enough");
  const src = fs.readFileSync(new URL("../src/orchestrator.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(runItem\.implCompleted \? noVerifierAvailable\(config, state\) : noImplementerAvailable\(config, state\)\) \{/);
  assert.match(src, /add: \[config\.labels\.queued\],\s+remove: \[config\.labels\.inProgress\],\s+\}\);\s+state\.upsertItem\(repoFull, issue\.number, \{ stage: "paused_rate_limit" \}\);/);
});

test("#1155 / PR #1335: no second start while another run holds the lease; implemented work needs a free verifier", async () => {
  const fsMod = await import("node:fs");
  const osMod = await import("node:os");
  const pathMod = await import("node:path");
  const { StateStore } = await import("../src/state.mjs");
  const { runIssue, noVerifierAvailable } = await import("../src/orchestrator.mjs");
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "vf-lease-"));
  const state = new StateStore(pathMod.join(dir, "state.json"));
  try {
    assert.equal(state.acquireLease("o/r", 7, "other-host:1"), true);
    assert.equal(state.leaseHolder("o/r", 7), "other-host:1");
    const res = await runIssue({ repoConfig: { owner: "o", name: "r" }, issue: { number: 7 }, state, logger: null });
    assert.deepEqual(res, { status: "already_running", issue: 7 });
    state.releaseLease("o/r", 7, "other-host:1");
    assert.equal(state.leaseHolder("o/r", 7), null);
  } finally {
    state.close();
    fsMod.rmSync(dir, { recursive: true, force: true });
  }
  const cooling = new Set(["cursor", "claude"]);
  assert.equal(noVerifierAvailable({ runtime: { verifierDriver: "cursor", verifierFailover: "claude" } }, { isDriverCoolingDown: (d) => cooling.has(d) }), true);
  assert.equal(noVerifierAvailable({ runtime: { verifierDriver: "cursor", verifierFailover: "claude,devin" } }, { isDriverCoolingDown: (d) => cooling.has(d) }), false);
});

test("tests first: criteria plus code changes with no test file go back before Gate B; docs-only changes are exempt", async () => {
  const { testsFirstGap } = await import("../src/gates.mjs");
  const body = "## Acceptance criteria\n- [ ] works";
  assert.equal(testsFirstGap({ issueBody: body, changedFiles: ["packages/server/src/a.ts"] }), true);
  assert.equal(testsFirstGap({ issueBody: body, changedFiles: ["packages/server/src/a.ts", "packages/server/src/a.test.ts"] }), false);
  assert.equal(testsFirstGap({ issueBody: body, changedFiles: ["docs/guide.md"] }), false);
  assert.equal(testsFirstGap({ issueBody: body, changedFiles: ["packages/server/wrangler.toml", ".github/workflows/ci.yml"] }), false, "config and CI-only changes are exempt");
  assert.equal(testsFirstGap({ issueBody: "No criteria here", changedFiles: ["packages/server/src/a.ts"] }), false);
});

test("effort by stage and cache-friendly prompts: mechanical fixes on the fast tier; variable parts at the end of prompts", async () => {
  const { fixerTierFor } = await import("../src/orchestrator.mjs");
  assert.equal(fixerTierFor({ name: "lint" }, "high"), "fast");
  assert.equal(fixerTierFor({ name: "affected-typecheck" }, "standard"), "fast");
  assert.equal(fixerTierFor({ name: "affected-test" }, "fast"), "standard", "test failures need judgment");
  assert.equal(fixerTierFor({ name: "threat-model-check" }, "high"), "high");
  for (const name of ["implementer", "fixer"]) {
    const text = fs.readFileSync(new URL(`../prompts/${name}.md`, import.meta.url), "utf8");
    assert.ok(text.indexOf("{{ISSUE_BODY}}") > text.indexOf("## Required Final Output"), `${name}: the issue comes after the stable instructions`);
    assert.ok(text.indexOf("{{PROJECT_RULES}}") < text.indexOf("{{ISSUE_BODY}}"), `${name}: project rules stay in the stable prefix`);
  }
});
