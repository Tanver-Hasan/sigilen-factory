import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fetchFailedRunLogs } from "../src/github.mjs";
import { runResearchAndPlan } from "../src/planner.mjs";

function withFakeGh(script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-gh-"));
  fs.writeFileSync(path.join(dir, "gh"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const prevPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${prevPath}`;
  return () => {
    process.env.PATH = prevPath;
    fs.rmSync(dir, { recursive: true, force: true });
  };
}

test("fetchFailedRunLogs attaches the failed workflow log excerpt for CI fixers", async () => {
  const restore = withFakeGh(`
if [ "$1" = "api" ]; then
  echo '{"workflow_runs":[{"id":42,"name":"Verify","status":"completed","conclusion":"failure","html_url":"https://example.test/runs/42"}]}'
elif [ "$1" = "run" ] && [ "$2" = "view" ]; then
  echo "FAIL packages/api/src/auth.test.ts > rejects expired tokens"
fi`);
  try {
    const logs = await fetchFailedRunLogs("o", "r", "abc123");
    assert.match(logs, /Failed Workflow: Verify/);
    assert.match(logs, /rejects expired tokens/);
  } finally {
    restore();
  }
});

test("runResearchAndPlan returns a clean aborted result when the owner stops the turn", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vf-planner-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "--bare", "-q", "origin.git");
  fs.mkdirSync(path.join(root, "repos"));
  git("clone", "-q", path.join(root, "origin.git"), path.join(root, "repos", "demo"));
  const controller = new AbortController();
  controller.abort();
  try {
    const result = await runResearchAndPlan({
      config: {
        runtime: {
          reposDir: path.join(root, "repos"),
          implementerDriver: "claude",
          models: { claude: { high: "opus" } },
        },
      },
      repoConfig: { owner: "o", name: "demo" },
      goal: "Add audit logging",
      driver: "claude",
      publish: false,
      state: null,
      logger: null,
      signal: controller.signal,
    });
    assert.equal(result.aborted, true);
    assert.equal(result.draftPlan, null);
    assert.equal(result.planUpdated, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
