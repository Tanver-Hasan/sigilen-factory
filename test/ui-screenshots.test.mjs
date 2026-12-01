import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { captureUiScreenshots, screenshotsApply, screenshotsSection, touchesUi } from "../src/ui-screenshots.mjs";

test("UI screenshots: run only for UI changes when configured; PNGs listed for Gate B; the folder is git-excluded", async () => {
  const repoConfig = { uiPackages: ["packages/dashboard"], uiScreenshots: { command: "make-shots" } };
  assert.equal(touchesUi(repoConfig, ["packages/server/src/a.ts"]), false);
  assert.equal(touchesUi(repoConfig, ["packages/dashboard/src/pages/Orgs.tsx"]), true);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-shots-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    const seen = [];
    const sandboxRunner = async ({ shellCmd, extraEnv }) => {
      seen.push([shellCmd, extraEnv.FACTORY_SCREENSHOT_DIR, extraEnv.FACTORY_CHANGED_FILES]);
      fs.writeFileSync(path.join(dir, extraEnv.FACTORY_SCREENSHOT_DIR, "orgs-list.png"), "png");
      fs.writeFileSync(path.join(dir, extraEnv.FACTORY_SCREENSHOT_DIR, "notes.txt"), "x");
      return { code: 0 };
    };
    const none = await captureUiScreenshots({ config: { runtime: {} }, repoConfig, worktreePath: dir, changedFiles: ["packages/server/src/a.ts"], sandboxRunner });
    assert.equal(none.ran, false, "not a UI change");
    const shots = await captureUiScreenshots({ config: { runtime: {} }, repoConfig, worktreePath: dir, changedFiles: ["packages/dashboard/src/pages/Orgs.tsx"], sandboxRunner });
    assert.deepEqual(shots.files, [".factory/screenshots/orgs-list.png"]);
    assert.deepEqual(seen[0], ["make-shots", ".factory/screenshots", "packages/dashboard/src/pages/Orgs.tsx"]);
    assert.match(fs.readFileSync(path.join(dir, ".git", "info", "exclude"), "utf8"), /^\.factory\/$/m, "never committed or diffed");
    assert.match(screenshotsSection(shots), /Open each image[\s\S]*- \.factory\/screenshots\/orgs-list\.png/);
    assert.equal(screenshotsSection({ ran: false, files: [] }), "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("uiScreenshots.paths decides when screenshots run, without changing what counts as a UI package", () => {
  const repoConfig = { uiPackages: ["packages/dashboard"], uiScreenshots: { command: "node s.mjs", paths: ["packages/ui/", "packages/server/src/"] } };
  assert.equal(screenshotsApply(repoConfig, ["packages/server/src/handlers/login.ts"]), true);
  assert.equal(screenshotsApply(repoConfig, ["packages/dashboard/src/App.tsx"]), false, "paths replace uiPackages for screenshots");
  assert.equal(touchesUi(repoConfig, ["packages/server/src/handlers/login.ts"]), false, "uiPackages unchanged for the UI coverage check");
  assert.equal(screenshotsApply({ uiPackages: ["packages/dashboard"], uiScreenshots: { command: "x" } }, ["packages/dashboard/src/App.tsx"]), true, "no paths: uiPackages as before");
});
