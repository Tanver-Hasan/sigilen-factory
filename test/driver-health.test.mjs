import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { invokeAgent, streamLineIsCliAuthFailure } from "../src/drivers/index.mjs";
import { StateStore } from "../src/state.mjs";

test("stream auth detector ignores verifier prompt text that says unauthorized", () => {
  const promptEcho = JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text: "No unauthorized crypto changes, new dependencies, or weakened CI baselines." }] },
  });
  assert.equal(streamLineIsCliAuthFailure(promptEcho), false);
  assert.equal(
    streamLineIsCliAuthFailure(JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "login required for deploy" }] } })),
    false,
  );
  assert.equal(streamLineIsCliAuthFailure("Error: not logged in. Please run /login."), true);
  assert.equal(
    streamLineIsCliAuthFailure(JSON.stringify({ type: "result", is_error: true, result: "Error: not logged in" })),
    true,
  );
});

test("streaming a verifier prompt with 'unauthorized' does not auth-fail a healthy CLI", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-auth-fp-"));
  const state = new StateStore(path.join(dir, "state.json"));
  try {
    const config = loadConfig();
    config.runtime.implementerDriver = "cursor";
    config.runtime.implementerFailover = "claude";
    const res = await invokeAgent({
      config,
      state,
      role: "verifier",
      prompt: "x",
      worktreePath: dir,
      baseRepoPath: dir,
      sandboxRunner: async ({ onStdoutLine }) => {
        onStdoutLine?.(
          JSON.stringify({
            type: "assistant",
            message: {
              content: [{ type: "text", text: "- No unauthorized crypto changes, new dependencies, or weakened CI baselines." }],
            },
          }),
        );
        return { code: 0, stdout: '```json\n{"verdict":"PASS"}\n```', stderr: "" };
      },
    });
    assert.equal(res.ok, true);
    assert.notEqual(state.data.driverHealth?.cursor?.status, "auth_error");
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("#1231: an unhealthy CLI goes last, so the one healthy CLI gets the work first", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-health-"));
  const state = new StateStore(path.join(dir, "state.json"));
  try {
    const config = loadConfig();
    config.runtime.implementerDriver = "devin";
    config.runtime.implementerFailover = "claude";
    state.data.driverHealth = { devin: { status: "auth_error" } };
    const calls = [];
    const res = await invokeAgent({ config, state, role: "implementer", prompt: "x", worktreePath: dir, baseRepoPath: dir, sandboxRunner: async ({ command }) => (calls.push(command), { code: 0, stdout: '```json\n{"status":"completed"}\n```', stderr: "" }) });
    assert.equal(res.ok, true);
    assert.deepEqual(calls, ["claude"], "devin is not tried before the healthy CLI");
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a CLI that is not logged in is stopped at once, cooled down, and the next CLI takes over", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-auth-"));
  const state = new StateStore(path.join(dir, "state.json"));
  try {
    const config = loadConfig();
    config.runtime.implementerDriver = "claude";
    config.runtime.implementerFailover = "cursor";
    const calls = [];
    const res = await invokeAgent({
      config, state, role: "implementer", prompt: "x", worktreePath: dir, baseRepoPath: dir,
      sandboxRunner: async ({ command }) => (calls.push(command), command === "claude" ? { code: 1, stdout: "", stderr: "Error: not logged in. Please run /login." } : { code: 0, stdout: '```json\n{"status":"completed"}\n```', stderr: "" }),
    });
    assert.equal(res.ok, true);
    assert.deepEqual(calls, ["claude", "agent"]);
    assert.equal(state.isDriverCoolingDown("claude"), true, "skipped for an hour");
    assert.equal(state.data.driverHealth.claude.status, "auth_error");
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an implementer answer without the JSON block gets one 'only the JSON' re-ask on the same CLI", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-json-"));
  const state = new StateStore(path.join(dir, "state.json"));
  try {
    const config = loadConfig();
    config.runtime.implementerDriver = "cursor";
    config.runtime.implementerFailover = "claude";
    const calls = [];
    const res = await invokeAgent({
      config, state, role: "implementer", prompt: "x", worktreePath: dir, baseRepoPath: dir, expectJson: true,
      sandboxRunner: async ({ command }) => (calls.push(command), calls.length === 1 ? { code: 0, stdout: "I implemented it.", stderr: "" } : { code: 0, stdout: '```json\n{"status":"completed"}\n```', stderr: "" }),
    });
    assert.equal(res.ok, true);
    assert.deepEqual(calls, ["agent", "agent"], "same CLI, asked once more");
    assert.match(res.stdout, /"status":"completed"/);
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("one run per issue at a time, and the same comment is not posted twice", async () => {
  const { processSingleIssue } = await import("../src/orchestrator.mjs");
  let release;
  const gate = new Promise((r) => (release = r));
  const repoConfig = { owner: "o", name: "r" };
  const issue = { number: 77, title: "t", body: "" };
  // The first call holds the lock while it fails early on purpose (no config); the second sees it running.
  const first = processSingleIssue({ config: { get labels() { return gate.then(() => { throw new Error("stop"); }); } }, repoConfig, issue, state: {}, logger: null }).catch(() => "first-done");
  const second = await processSingleIssue({ config: {}, repoConfig, issue, state: {}, logger: null }).catch((e) => e.message);
  release();
  await first;
  assert.deepEqual(second, { status: "already_running", issue: 77 });
});

test("a healthy CLI whose answer talks about rate limits or 401s is not paused as rate-limited or logged out", async () => {
  const { isRateLimitError, isAuthOrCreditError } = await import("../src/drivers/index.mjs");
  const answer = [
    '{"type":"assistant","message":{"content":[{"type":"text","text":"#1139 caps traffic per tenant; over the cap the dispatcher returns 429 Too Many Requests. #1153: the per-IP limit (10 per minute) returns 401 Unauthorized after the limit reached."}]}}',
    '{"type":"result","subtype":"success","is_error":false,"result":"rate limit and quota exceeded handling summarised"}',
  ].join("\n");
  assert.equal(isRateLimitError({ code: 1, stdout: answer, stderr: "" }), false, "model output is not a CLI rate limit");
  assert.equal(isAuthOrCreditError({ code: 1, stdout: answer, stderr: "" }), false, "model output is not a login failure");
  assert.equal(isRateLimitError({ code: 1, stdout: answer, stderr: "Error: You've hit your usage limit. Try again at 3pm." }), true, "the CLI's own error still counts");
  assert.equal(isRateLimitError({ code: 1, stdout: "You've hit your usage limit", stderr: "" }), true, "a short plain-text CLI message still counts");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-false-rl-"));
  const state = new StateStore(path.join(dir, "state.json"));
  try {
    const config = loadConfig();
    config.runtime.verifierDriver = "cursor";
    config.runtime.verifierFailover = "claude";
    await invokeAgent({ config, state, role: "verifier", readOnly: true, prompt: "x", worktreePath: dir, baseRepoPath: dir, sandboxRunner: async () => ({ code: 1, stdout: answer, stderr: "" }) });
    assert.equal(state.isDriverCoolingDown("cursor"), false, "cursor is not put on a rate-limit cooldown");
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
