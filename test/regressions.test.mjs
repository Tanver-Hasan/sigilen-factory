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
  case "$*" in
    *"/jobs/"*"/logs"*) echo "FAIL packages/api/src/auth.test.ts > rejects expired tokens" ;;
    *"/runs/42/jobs"*) echo '{"jobs":[{"id":420,"name":"Verify / Checks","conclusion":"failure","html_url":"https://example.test/job/420","steps":[{"name":"Test","conclusion":"failure"}]}]}' ;;
    *) echo '{"workflow_runs":[{"id":42,"name":"Verify","status":"completed","conclusion":"failure","html_url":"https://example.test/runs/42"}]}' ;;
  esac
fi`);
  try {
    const logs = await fetchFailedRunLogs("o", "r", "abc123");
    assert.match(logs, /Failed job: Verify \/ Checks \(step: Test\)/);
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

test("the prompt's example JSON is never taken as the agent's answer", async () => {
  const { extractFinalJson } = await import("../src/gates.mjs");
  const template = '```json\n{"status": "completed | already_completed | needs_owner_approval | blocked", "summary": "One concise paragraph describing what was implemented, why it is already completed on main, or why approval/intervention is needed."}\n```';
  assert.equal(extractFinalJson(`Error: usage limit reached\n${template}`), null, "an echoed template alone is no answer");
  const real = '```json\n{"status": "completed", "summary": "Added the endpoint"}\n```';
  assert.deepEqual(extractFinalJson(`${template}\n...work...\n${real}`), { status: "completed", summary: "Added the endpoint" });
  assert.deepEqual(extractFinalJson(`${real}\n${template}`), { status: "completed", summary: "Added the endpoint" }, "a later echo does not hide the real answer");
  assert.equal(extractFinalJson('```json\n{"verdict": "PASS | FAIL", "summary": "x"}\n```'), null, "verifier template too");
});

test("GitHub reads used by Run Next and the coordinator call gh correctly (no-epic queue, single issue)", async () => {
  const { fetchOpenIssuesByLabel, fetchSingleIssue } = await import("../src/github.mjs");
  const restore = withFakeGh(`
if [ "$1" = "issue" ] && [ "$2" = "list" ]; then
  echo '[{"number":7,"title":"Queued","state":"OPEN","body":"b","labels":[{"name":"factory:queued"}]}]'
elif [ "$1" = "issue" ] && [ "$2" = "view" ]; then
  echo '{"number":7,"title":"Queued","state":"OPEN","body":"b","labels":[]}'
fi`);
  try {
    const queued = await fetchOpenIssuesByLabel("o", "r", "factory:queued");
    assert.equal(queued[0].number, 7);
    const one = await fetchSingleIssue("o", "r", 7);
    assert.equal(one?.number ?? one?.issue?.number, 7);
  } finally {
    restore();
  }
});

test("guard: every ghRead call passes the argument list first (the bug that crashed Run Next)", () => {
  const src = fs.readFileSync(new URL("../src/github.mjs", import.meta.url), "utf8");
  assert.equal((src.match(/ghRead\(\s*"/g) || []).length, 0, 'ghRead(args, options) must not be called with "gh"');
});
