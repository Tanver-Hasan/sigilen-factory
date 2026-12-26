import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { buildAntigravityInvocation } from "../src/drivers/antigravity.mjs";
import { buildClaudeInvocation } from "../src/drivers/claude.mjs";
import { buildDriverInvocation, invokeAgent, isDriverMissingError, isRateLimitError, selectDistributedDrivers } from "../src/drivers/index.mjs";
import { buildWorkerAuthEnv } from "../src/drivers/sandbox.mjs";
import { createWorkerStreamTracker, finishIssuePipeline, getLiveAgentsSnapshot, startIssuePipeline, syncPipelinesWithTrackedItems, updateIssuePipeline } from "../src/drivers/stream-tracker.mjs";
import { extractOAuthUrl } from "../src/drivers/oauth-login.mjs";
import { StateStore } from "../src/state.mjs";

test("buildWorkerAuthEnv forwards subscription/cursor/read-only-CF tokens without leaking write or director keys", () => {
  const auth = buildWorkerAuthEnv({
    ANTHROPIC_API_KEY: "sk-ant-director-only",
    CLOUDFLARE_API_TOKEN: "cf-write-never-forward",
    CLAUDE_CODE_OAUTH_TOKEN: "oauth-sub-token",
    CURSOR_API_KEY: "cursor-key-123",
    CLOUDFLARE_READONLY_API_TOKEN: "cf-ro-123",
    CLOUDFLARE_ACCOUNT_ID: "acct-999",
  });
  assert.deepEqual(auth.args, [
    "-e",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "-e",
    "CURSOR_API_KEY",
    "-e",
    "CLOUDFLARE_READONLY_API_TOKEN",
    "-e",
    "CLOUDFLARE_API_TOKEN",
    "-e",
    "CLOUDFLARE_ACCOUNT_ID",
  ]);
  assert.deepEqual(auth.env, {
    CLAUDE_CODE_OAUTH_TOKEN: "oauth-sub-token",
    CURSOR_API_KEY: "cursor-key-123",
    CLOUDFLARE_READONLY_API_TOKEN: "cf-ro-123",
    CLOUDFLARE_API_TOKEN: "cf-ro-123",
    CLOUDFLARE_ACCOUNT_ID: "acct-999",
  });

  const optInApi = buildWorkerAuthEnv({
    WORKER_ANTHROPIC_API_KEY: "sk-ant-worker-opt-in",
  });
  assert.deepEqual(optInApi.args, ["-e", "ANTHROPIC_API_KEY"]);
  assert.deepEqual(optInApi.env, { ANTHROPIC_API_KEY: "sk-ant-worker-opt-in" });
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
  assert.equal(buildDriverInvocation("devin", { prompt: "hi", model: "default", readOnly: false }).command, "bash");

  // Least-busy distribution for sequential Resume (Auto): if antigravity is busy, pick idle cursor next
  const res3 = selectDistributedDrivers({
    config: cfg,
    state: claudeCooldownState,
    count: 1,
    activeDriverCounts: { antigravity: 1, cursor: 0, devin: 1 },
  });
  assert.equal(res3.assignments[0].primary, "cursor");
});

test("a final answer that mentions a login problem is not the CLI losing its login", async () => {
  const { streamLineIsCliAuthFailure } = await import("../src/drivers/index.mjs");
  const answer = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "I could not open the PR: gh returns \"You are not logged into any GitHub hosts\". Session expired copy is now shown on 401." });
  assert.equal(streamLineIsCliAuthFailure(answer), false);
  const failed = JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "Invalid API key · Please run /login" });
  assert.equal(streamLineIsCliAuthFailure(failed), true);
  assert.equal(streamLineIsCliAuthFailure("Not logged in. Please run claude login"), true, "plain CLI output still counts");
});

test("isDriverMissingError matches a worker entrypoint exec failure", () => {
  assert.equal(
    isDriverMissingError({ code: 127, stdout: "", stderr: "/usr/local/bin/worker-entrypoint.sh: line 61: exec: devin: not found" }),
    true
  );
  assert.equal(isDriverMissingError({ code: 0, stdout: "OK", stderr: "" }), false);
  assert.equal(isDriverMissingError({ code: 1, stdout: "", stderr: "sh: 1: claude: command not found" }), true);
  // A run that streamed events ran: what its tools printed says nothing about the CLI.
  const stream = `{"type":"user","message":{"content":[{"type":"tool_result","content":"/bin/bash: line 1: ss: command not found"}]}}\n{"type":"result","subtype":"error_max_turns","is_error":true}`;
  assert.equal(isDriverMissingError({ code: 1, stdout: stream, stderr: "" }), false);
});

test("extractOAuthUrl parses Cursor and Claude headless OAuth URLs cleanly", () => {
  assert.equal(
    extractOAuthUrl(
      "Open a browser and navigate to this link: https://cursor.com/loginDeepControl?challenge=abc&uuid=123\n"
    ),
    "https://cursor.com/loginDeepControl?challenge=abc&uuid=123"
  );
  assert.equal(
    extractOAuthUrl(
      "\x1B[36mIf the browser didn't open, visit:\nhttps://claude.ai/oauth/authorize?code_challenge=xyz\x1B[0m\nPaste code here > "
    ),
    "https://claude.ai/oauth/authorize?code_challenge=xyz"
  );
  assert.equal(
    extractOAuthUrl(
      "Visit https://app.devin.ai/auth/cli/continue?state=abc&code_challenge=xyz to sign in, then copy the code and paste it below.\n"
    ),
    "https://app.devin.ai/auth/cli/continue?state=abc&code_challenge=xyz"
  );
  assert.equal(extractOAuthUrl("no link here"), null);
});

test("buildDevinInvocation uses the headless CLI session, not an API key", () => {
  const inv = buildDriverInvocation("devin", {
    prompt: "Reply OK",
    model: "default",
    readOnly: true,
  });
  assert.equal(inv.command, "bash");
  assert.equal(inv.args[0], "-c");
  assert.match(inv.args[1], /--process-model/);
  assert.match(inv.args[1], /in-process/);
  assert.match(inv.args[1], /--permission-mode/);
  assert.match(inv.args[1], /--prompt-file/);
  assert.match(inv.args[1], /auto/);
  assert.doesNotMatch(inv.args[1], /--yes/);
  assert.doesNotMatch(inv.args[1], /--output-format/);
  assert.equal(inv.stdin, "Reply OK");
});

test("open PRs stay on the active pipeline until deploy, then the slot is released", () => {
  const repo = "hold/pipeline-test";
  const issueNumber = 99001;
  finishIssuePipeline(repo, issueNumber);
  try {
    syncPipelinesWithTrackedItems([
      {
        repo,
        issueNumber,
        title: "Hold until deploy",
        stage: "pr_open",
        prNumber: 42,
        lastDriver: "cursor",
        lastModel: "grok-4.7-high",
      },
    ]);
    const held = getLiveAgentsSnapshot().pipelines.find((p) => p.repo === repo && p.issueNumber === issueNumber);
    assert.equal(held?.phase, "pr_review");
    assert.match(held?.currentStep || "", /PR #42 opened/);
    assert.equal(held?.activeDriver, "cursor");

    startIssuePipeline({ repo, issueNumber: 99002, title: "still coding", tier: "standard" });
    syncPipelinesWithTrackedItems([
      { repo, issueNumber: 99002, title: "still coding", stage: "implementing" },
    ]);
    const coding = getLiveAgentsSnapshot().pipelines.find((p) => p.issueNumber === 99002);
    assert.equal(coding?.phase, "implementing");

    syncPipelinesWithTrackedItems([
      { repo, issueNumber, title: "Hold until deploy", stage: "merged", prNumber: 42 },
    ]);
    const merging = getLiveAgentsSnapshot().pipelines.find((p) => p.issueNumber === issueNumber);
    assert.equal(merging?.phase, "deploying");
    assert.match(merging?.currentStep || "", /deploying to production/);

    syncPipelinesWithTrackedItems([
      { repo, issueNumber, title: "Hold until deploy", stage: "monitoring_deploy", prNumber: 42 },
    ]);
    const monitoring = getLiveAgentsSnapshot().pipelines.find((p) => p.issueNumber === issueNumber);
    assert.equal(monitoring?.phase, "monitoring_deploy");
    assert.match(monitoring?.currentStep || "", /monitoring live post-deploy/);

    syncPipelinesWithTrackedItems([
      { repo, issueNumber, title: "Hold until deploy", stage: "deployed", prNumber: 42 },
    ]);
    assert.equal(
      getLiveAgentsSnapshot().pipelines.some((p) => p.issueNumber === issueNumber),
      false
    );

    // Path-filtered merge: no Deploy workflow → deploy_skipped must drop the card (#1165 / PR #1332).
    syncPipelinesWithTrackedItems([
      { repo, issueNumber, title: "Hold until deploy", stage: "merged", prNumber: 42 },
    ]);
    assert.equal(
      getLiveAgentsSnapshot().pipelines.find((p) => p.issueNumber === issueNumber)?.phase,
      "deploying"
    );
    syncPipelinesWithTrackedItems([
      { repo, issueNumber, title: "Hold until deploy", stage: "deploy_skipped", prNumber: 42 },
    ]);
    assert.equal(
      getLiveAgentsSnapshot().pipelines.some((p) => p.issueNumber === issueNumber),
      false,
      "deploy_skipped clears the deploying card"
    );
  } finally {
    finishIssuePipeline(repo, issueNumber);
    finishIssuePipeline(repo, 99002);
  }
});

test("a merged issue moves off a stale Gate A card, an open PR re-check stays on it", () => {
  const repo = "hold/stale-gate";
  const issueNumber = 99003;
  finishIssuePipeline(repo, issueNumber);
  try {
    startIssuePipeline({ repo, issueNumber, title: "Poppy", tier: "standard" });
    updateIssuePipeline(repo, issueNumber, { phase: "gate_a", currentStep: "Gate A: ci-test" });
    syncPipelinesWithTrackedItems([
      { repo, issueNumber, title: "Poppy", stage: "merged", prNumber: 1626 },
    ]);
    const merged = getLiveAgentsSnapshot().pipelines.find((p) => p.issueNumber === issueNumber);
    assert.equal(merged?.phase, "deploying");
    assert.match(merged?.currentStep || "", /PR #1626 merged — deploying to production/);

    updateIssuePipeline(repo, issueNumber, { phase: "gate_a", currentStep: "Gate A: ci-test" });
    syncPipelinesWithTrackedItems([
      { repo, issueNumber, title: "Poppy", stage: "pr_open", prNumber: 1626 },
    ]);
    assert.equal(
      getLiveAgentsSnapshot().pipelines.find((p) => p.issueNumber === issueNumber)?.phase,
      "gate_a",
      "an open PR re-running Gate A keeps that card"
    );

    syncPipelinesWithTrackedItems([
      { repo, issueNumber, title: "Poppy", stage: "deploy_skipped", prNumber: 1626 },
    ]);
    assert.equal(
      getLiveAgentsSnapshot().pipelines.some((p) => p.issueNumber === issueNumber),
      false,
      "a finished stage drops a card left on Gate A"
    );
  } finally {
    finishIssuePipeline(repo, issueNumber);
  }
});

test("a Claude run that used all its turns continues in the same session, a bounded number of times", async () => {
  const { shouldContinueAfterTurnCap } = await import("../src/drivers/index.mjs");
  const capped = { apiError: { subtype: "error_max_turns" } };
  assert.equal(shouldContinueAfterTurnCap({ signals: capped, result: { code: 1 }, driver: "claude", sessionId: "s1", done: 0, max: 3 }), true);
  assert.equal(shouldContinueAfterTurnCap({ signals: capped, result: { code: 1 }, driver: "claude", sessionId: "s1", done: 3, max: 3 }), false, "bounded");
  assert.equal(shouldContinueAfterTurnCap({ signals: capped, result: { code: 1 }, driver: "claude", sessionId: null, max: 3 }), false, "nothing to resume");
  assert.equal(shouldContinueAfterTurnCap({ signals: capped, result: { code: 1 }, driver: "cursor", sessionId: "s1", max: 3 }), false);
  assert.equal(shouldContinueAfterTurnCap({ signals: {}, result: { code: 1, stderr: "Error: Reached max turns (60)" }, driver: "claude", sessionId: "s1", max: 3 }), true);
  assert.equal(shouldContinueAfterTurnCap({ signals: { apiError: { subtype: "error_during_execution" } }, result: { code: 1, stderr: "boom" }, driver: "claude", sessionId: "s1", max: 3 }), false);
  assert.equal(shouldContinueAfterTurnCap({ signals: capped, result: { code: 1 }, driver: "claude", sessionId: "s1", max: 0 }), false, "switched off");
});
