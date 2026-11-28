import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildContextPack, extractSearchTerms, findLikelyFiles } from "../src/context-pack.mjs";
import { recordReplayCandidate } from "../src/replay-candidates.mjs";

test("context pack: terms from the issue find likely files, their tests and past blocks on similar work", async () => {
  assert.deepEqual(extractSearchTerms("Keep `wildcardPublishBlockers` and TENANT_WILDCARD_ROUTING off; tenant_databases scoped; see the docs"), ["wildcardPublishBlockers", "TENANT_WILDCARD_ROUTING", "tenant_databases"]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-ctx-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    fs.mkdirSync(path.join(dir, "packages/cp/src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "migrations"), { recursive: true });
    fs.writeFileSync(path.join(dir, "packages/cp/src/routes.ts"), "export const wildcardPublishBlockers = () => [];\n// tenant_databases\n");
    fs.writeFileSync(path.join(dir, "packages/cp/src/routes.test.ts"), "import { wildcardPublishBlockers } from './routes';\n");
    fs.writeFileSync(path.join(dir, "migrations/0001_x.sql"), "-- tenant_databases\n");
    fs.writeFileSync(path.join(dir, "packages/cp/README.md"), "wildcardPublishBlockers tenant_databases\n");
    const likely = await findLikelyFiles(dir, ["wildcardPublishBlockers", "tenant_databases"]);
    assert.equal(likely.files[0], "packages/cp/src/routes.ts", "more matching terms and source code first");
    assert.ok(!likely.files.some((f) => f.endsWith(".md")), "docs are left out");
    assert.ok(likely.tests.includes("packages/cp/src/routes.test.ts"));
    assert.deepEqual(likely.packages, ["cp"]);
    const stateFile = path.join(dir, "state", "state.json");
    recordReplayCandidate(stateFile, { repo: "o/r", issue: 1129, blockKind: "gate_a", reason: "Gate A failed in packages/cp: wildcardPublishBlockers asserted empty" });
    const pack = await buildContextPack({ worktreePath: dir, issueTitle: "Wildcard", issueBody: "Use `wildcardPublishBlockers`", stateFile, repoFull: "o/r" });
    assert.match(pack.markdown, /### Likely files[\s\S]*packages\/cp\/src\/routes\.ts/);
    assert.match(pack.markdown, /### Their tests\n- packages\/cp\/src\/routes\.test\.ts/);
    assert.match(pack.markdown, /### Past blocks on similar work[\s\S]*#1129 \(gate_a\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
