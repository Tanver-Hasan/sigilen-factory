import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { buildAntigravityInvocation } from "../src/drivers/antigravity.mjs";
import { buildClaudeInvocation } from "../src/drivers/claude.mjs";
import { buildDriverInvocation, invokeAgent, isRateLimitError, selectDistributedDrivers } from "../src/drivers/index.mjs";
import { buildWorkerAuthEnvArgs } from "../src/drivers/sandbox.mjs";
import { createWorkerStreamTracker, getLiveAgentsSnapshot } from "../src/drivers/stream-tracker.mjs";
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
  config.runtime.implementerDriver = "claude";
  config.runtime.implementerFailover = "cursor";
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

test("buildAntigravityInvocation omits auto-approve for verifier and enables it for implementer", () => {
  const verifier = buildAntigravityInvocation({
    prompt: "audit diff",
    model: "gemini-4-neon-xhigh",
    readOnly: true,
  });
  assert.equal(verifier.command, "agy");
  assert.ok(!verifier.args.includes("--mode"));
  assert.ok(!verifier.args.includes("plan"));
  assert.ok(!verifier.args.includes("--dangerously-skip-permissions"));

  const impl = buildAntigravityInvocation({
    prompt: "implement issue",
    model: "gemini-4-neon-high",
    readOnly: false,
  });
  assert.ok(impl.args.includes("--dangerously-skip-permissions"));
  assert.ok(!impl.args.includes("plan"));
});

test("invokeAgent fails over across 3-way chain (claude -> cursor -> antigravity)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-drv3-"));
  const state = new StateStore(path.join(tmpDir, "state.json"));
  const config = loadConfig();
  config.runtime.implementerDriver = "claude";
  config.runtime.implementerFailover = "cursor,antigravity";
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
      if (command === "claude" || command === "agent") {
        return { code: 1, stdout: "", stderr: "429 Too Many Requests", durationMs: 40 };
      }
      return { code: 0, stdout: '```json\n{"status":"completed"}\n```', stderr: "", durationMs: 90 };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.driver, "antigravity");
  assert.deepEqual(calls, ["claude", "agent", "agy"]);
  assert.equal(state.isDriverCoolingDown("claude"), true);
  assert.equal(state.isDriverCoolingDown("cursor"), true);
  assert.equal(state.isDriverCoolingDown("antigravity"), false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("invokeAgent fails over from Claude to Antigravity on Anthropic credit/auth error", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-drv-auth-"));
  const state = new StateStore(path.join(tmpDir, "state.json"));
  const config = loadConfig();
  config.runtime.implementerDriver = "claude";
  config.runtime.implementerFailover = "antigravity,cursor";
  const calls = [];

  const res = await invokeAgent({
    config,
    state,
    role: "implementer",
    tier: "high",
    prompt: "implement issue",
    worktreePath: tmpDir,
    baseRepoPath: tmpDir,
    sandboxRunner: async ({ command }) => {
      calls.push(command);
      if (command === "claude") {
        return {
          code: 1,
          stdout: "",
          stderr: "Your credit balance is too low to access the Anthropic API.",
          durationMs: 30,
        };
      }
      return { code: 0, stdout: '```json\n{"status":"completed"}\n```', stderr: "", durationMs: 80 };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.driver, "antigravity");
  assert.deepEqual(calls, ["claude", "agy"]);
  assert.equal(state.isDriverCoolingDown("claude"), true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("createWorkerStreamTracker tracks nested subagents and extracts final result text", () => {
  const events = [];
  const logger = { info: (evt, data) => events.push({ evt, data }) };
  const tracker = createWorkerStreamTracker({
    workerId: "w-test-1",
    driver: "claude",
    model: "opus",
    role: "implementer",
    readOnly: false,
    logger,
  });

  tracker.handleLine(
    JSON.stringify({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "toolu_sub_1",
            name: "Agent",
            input: { subagent_type: "Explore", description: "Audit social.ts tests" },
          },
        ],
      },
    })
  );

  const mid = getLiveAgentsSnapshot();
  assert.equal(mid.workers.length, 1);
  assert.equal(mid.workers[0].subagents.length, 1);
  assert.equal(mid.workers[0].subagents[0].role, "Explore");
  assert.equal(mid.workers[0].subagents[0].status, "running");

  tracker.handleLine(
    JSON.stringify({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "toolu_sub_1", is_error: false }] },
    })
  );
  tracker.handleLine(JSON.stringify({ type: "result", result: '{"status":"completed"}' }));
  assert.equal(tracker.extractFinalText("raw"), '{"status":"completed"}');

  tracker.finish(0);
  const after = getLiveAgentsSnapshot();
  assert.equal(after.workers.length, 0);
  assert.ok(after.recentSubagents.some((s) => s.id === "toolu_sub_1" && s.status === "completed"));
  assert.equal(events.map((e) => e.evt).join(","), "subagent_start,subagent_complete,worker_result");
});

test("createWorkerStreamTracker extracts Antigravity stream-json result.response", () => {
  const tracker = createWorkerStreamTracker({
    workerId: "w-agy-1",
    driver: "antigravity",
    model: "gemini-4-neon-high",
    role: "verifier",
    readOnly: true,
  });

  tracker.handleLine(
    JSON.stringify({
      event: "result",
      result: { status: "SUCCESS", response: '```json\n{"verdict":"PASS","criteria":[],"defects":[]}\n```' },
    })
  );
  assert.ok(tracker.extractFinalText("raw").includes('"verdict":"PASS"'));
  tracker.finish(0);
});

test("selectDistributedDrivers prioritizes Claude Opus first and distributes parallel tasks across healthy LLMs", () => {
  const cfg = {
    runtime: {
      implementerDriver: "claude",
      implementerFailover: "antigravity,cursor,devin",
      verifierDriver: "antigravity",
      verifierFailover: "claude,cursor,devin",
    },
  };
  const healthyState = {
    data: {
      driverHealth: {
        claude: { status: "healthy" },
        antigravity: { status: "healthy" },
        cursor: { status: "healthy" },
        devin: { status: "unconfigured" },
      },
    },
    isDriverCoolingDown: () => false,
  };

  const res1 = selectDistributedDrivers({ config: cfg, state: healthyState, count: 4 });
  assert.deepEqual(res1.healthyPool, ["claude", "antigravity", "cursor"]);
  assert.deepEqual(
    res1.assignments.map((a) => a.primary),
    ["claude", "antigravity", "cursor", "claude"]
  );

  // When Claude is cooling down and Devin becomes healthy, slot 0 falls back cleanly and Devin joins the pool
  const claudeCooldownState = {
    data: {
      driverHealth: {
        claude: { status: "rate_limited" },
        antigravity: { status: "healthy" },
        cursor: { status: "healthy" },
        devin: { status: "healthy" },
      },
    },
    isDriverCoolingDown: (d) => d === "claude",
  };
  const res2 = selectDistributedDrivers({ config: cfg, state: claudeCooldownState, count: 3 });
  assert.deepEqual(res2.healthyPool, ["antigravity", "cursor", "devin"]);
  assert.deepEqual(
    res2.assignments.map((a) => a.primary),
    ["antigravity", "cursor", "devin"]
  );
  assert.equal(buildDriverInvocation("devin", { prompt: "hi", model: "default", readOnly: false }).command, "devin");

  // Least-busy distribution for sequential Resume (Auto): if antigravity is busy, pick idle cursor next
  const res3 = selectDistributedDrivers({
    config: cfg,
    state: claudeCooldownState,
    count: 1,
    activeDriverCounts: { antigravity: 1, cursor: 0, devin: 1 },
  });
  assert.equal(res3.assignments[0].primary, "cursor");
});
