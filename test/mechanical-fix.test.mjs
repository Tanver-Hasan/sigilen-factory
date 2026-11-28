import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { mechanicalFixFor, runMechanicalFix } from "../src/mechanical-fix.mjs";

const repoConfig = { autoFix: [{ match: "\\b(fmt|format|oxfmt)\\b", cmd: "fake-fmt" }, { match: "\\b(lint|oxlint)\\b", cmd: "fake-lint --fix" }] };

test("mechanical fixes: matched on the failed check's name only; run once; applied only when the tree changed", async () => {
  assert.equal(mechanicalFixFor(repoConfig, { name: "format-check" }).cmd, "fake-fmt");
  assert.equal(mechanicalFixFor(repoConfig, { name: "lint" }).cmd, "fake-lint --fix");
  assert.equal(mechanicalFixFor(repoConfig, { name: "affected-test", output: "Invalid date format; lint" }), null, "a test's output does not trigger it");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-mech-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    fs.writeFileSync(path.join(dir, "a.ts"), "const  x=1\n");
    const commands = [];
    // Stand-in sandbox: "formats" the file by rewriting it, like `vp fmt a.ts` would.
    const sandboxRunner = async ({ shellCmd }) => {
      commands.push(shellCmd);
      fs.writeFileSync(path.join(dir, "a.ts"), "const x = 1;\n");
      return { code: 0 };
    };
    const tried = new Set();
    const res = await runMechanicalFix({ config: { runtime: {} }, repoConfig, failedStep: { name: "format-check" }, worktreePath: dir, changedFiles: ["a.ts", "README"], tried, sandboxRunner });
    assert.equal(res.applied, true);
    assert.deepEqual(commands, ["fake-fmt 'a.ts'"], "only changed source files are passed");
    const again = await runMechanicalFix({ config: { runtime: {} }, repoConfig, failedStep: { name: "format-check" }, worktreePath: dir, changedFiles: ["a.ts"], tried, sandboxRunner });
    assert.equal(again.applied, false, "the same fix is not tried twice; the fixer takes over");
    const noChange = await runMechanicalFix({ config: { runtime: {} }, repoConfig, failedStep: { name: "lint" }, worktreePath: dir, changedFiles: ["a.ts"], sandboxRunner: async () => ({ code: 0 }) });
    assert.equal(noChange.applied, false, "nothing changed: not applied");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
