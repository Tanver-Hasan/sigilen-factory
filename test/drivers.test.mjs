import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { buildClaudeInvocation } from "../src/drivers/claude.mjs";
import { invokeAgent, isRateLimitError } from "../src/drivers/index.mjs";
import { buildWorkerAuthEnvArgs } from "../src/drivers/sandbox.mjs";
import { StateStore } from "../src/state.mjs";

test("buildWorkerAuthEnvArgs forwards subscription/cursor/read-only-CF tokens without leaking write or director keys", () => {
  const args = buildWorkerAuthEnvArgs({
    ANTHROPIC_API_KEY: "sk-ant-director-only",
    CLOUDFLARE_API_TOKEN: "cf-write-never-forward",
    CLAUDE_CODE_OAUTH_TOKEN: "oauth-sub-token",
    CURSOR_API_KEY: "cursor-key-123",
    CLOUDFLARE_READONLY_API_TOKEN: "cf-ro-123",
    CLOUDFLARE_ACCOUNT_ID: "acct-999",
  });
  assert.deepEqual(args, [
    "-e",
    "CLAUDE_CODE_OAUTH_TOKEN=oauth-sub-token",
    "-e",
    "CURSOR_API_KEY=cursor-key-123",
    "-e",
    "CLOUDFLARE_READONLY_API_TOKEN=cf-ro-123",
    "-e",
    "CLOUDFLARE_API_TOKEN=cf-ro-123",
    "-e",
    "CLOUDFLARE_ACCOUNT_ID=acct-999",
  ]);

  const optInApi = buildWorkerAuthEnvArgs({
    WORKER_ANTHROPIC_API_KEY: "sk-ant-worker-opt-in",
  });
  assert.deepEqual(optInApi, ["-e", "ANTHROPIC_API_KEY=sk-ant-worker-opt-in"]);
});

test("isRateLimitError detects subscription usage caps and HTTP 429", () => {
  assert.equal(isRateLimitError({ code: 1, stderr: "5-hour limit reached, try again at 4pm" }), true);
  assert.equal(isRateLimitError({ code: 1, stderr: "Error 429: Too Many Requests" }), true);
  assert.equal(isRateLimitError({ code: 1, stderr: "TypeError: undefined is not a function" }), false);
  assert.equal(isRateLimitError({ code: 0, stderr: "rate limit docs" }), false);
});

test("buildClaudeInvocation enforces read-only tools for verifier and sandboxed mode for implementer", () => {
  const verifier = buildClaudeInvocation({ prompt: "check", model: "opus", readOnly: true });
  assert.ok(verifier.args.includes("--allowedTools"));
  assert.ok(!verifier.args.includes("--dangerously-skip-permissions"));

  const impl = buildClaudeInvocation({ prompt: "build", model: "sonnet", readOnly: false });
  assert.ok(impl.args.includes("--dangerously-skip-permissions"));
});

test("invokeAgent fails over from Claude to Cursor on rate limit and records cooldown", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-drv-"));
  const state = new StateStore(path.join(tmpDir, "state.json"));
  const config = loadConfig();
  const calls = [];

  const res = await invokeAgent({
    config,
    state,
    role: "implementer",
    tier: "standard",
    prompt: "implement issue",
    worktreePath: tmpDir,
    baseRepoPath: tmpDir,
    sandboxRunner: async ({ command }) => {
      calls.push(command);
      if (command === "claude") {
        return { code: 1, stdout: "", stderr: "Usage limit reached. Try again later.", durationMs: 50 };
      }
      return { code: 0, stdout: '```json\n{"status":"completed"}\n```', stderr: "", durationMs: 120 };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.driver, "cursor");
  assert.deepEqual(calls, ["claude", "agent"]);
  assert.equal(state.isDriverCoolingDown("claude"), true);
  assert.equal(state.isDriverCoolingDown("cursor"), false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
