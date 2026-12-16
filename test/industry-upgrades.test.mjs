import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sendFactoryAlert } from "../src/alerts.mjs";
import { buildContextPack, extractReferencedTargets } from "../src/context-pack.mjs";
import { buildAntigravityInvocation } from "../src/drivers/antigravity.mjs";
import { buildCursorInvocation } from "../src/drivers/cursor.mjs";
import { acquireSandboxSlot, buildWorkerAuthEnv } from "../src/drivers/sandbox.mjs";
import { createDoomLoopDetector } from "../src/drivers/stream-tracker.mjs";
import { LessonsAndEvalsStore } from "../src/lessons.mjs";
import { deployFreesCapacity, findInterruptedResumableIssues, runRollingWorkerPool, selectBootResumeItems } from "../src/orchestrator.mjs";
import { formatGithubSnapshotForPlanner } from "../src/planner.mjs";
import { combineSecurityVerdicts } from "../src/security-gate.mjs";

test("createDoomLoopDetector trips after threshold identical non-read calls and resets on change", () => {
  const det = createDoomLoopDetector({ threshold: 3 });

  // Read-only tools are ignored and never trip
  for (let i = 0; i < 6; i++) {
    assert.equal(det.record("read_file", "packages/api/index.ts").tripped, false);
  }

  assert.equal(det.record("Bash", "pnpm test").tripped, false);
  assert.equal(det.record("Bash", "pnpm test").tripped, false);
  const third = det.record("Bash", "pnpm test");
  assert.equal(third.tripped, true);
  assert.equal(third.count, 3);
  assert.match(third.signature, /^bash:pnpm test/);

  // Changing target resets streak
  const next = det.record("Bash", "pnpm typecheck");
  assert.equal(next.tripped, false);
  assert.equal(next.count, 1);
});

test("extractReferencedTargets & buildContextPack preload package AGENTS.md", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vx-ctx-"));
  try {
    const pkgDir = path.join(tmpDir, "packages", "control-plane");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "AGENTS.md"),
      "# Control Plane Rules\nAlways use tenant-scoped D1 queries.\n",
      "utf8"
    );

    const body = "Update `packages/control-plane/src/routes/alerts.ts` and `apps/console/src/App.tsx`.";
    const targets = extractReferencedTargets(body);
    assert.ok(targets.packages.includes("control-plane"));
    assert.ok(targets.files.includes("packages/control-plane/src/routes/alerts.ts"));

    const pack = await buildContextPack({ worktreePath: tmpDir, issueBody: body });
    assert.match(pack.markdown, /packages\/control-plane\/AGENTS\.md/);
    assert.match(pack.markdown, /tenant-scoped D1 queries/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("sendFactoryAlert dispatches Slack, Discord, and generic webhooks", async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200 };
  };

  // No env vars -> cleanly skips
  const emptyRes = await sendFactoryAlert({
    event: "epic_completed",
    title: "Epic done",
    env: {},
    fetchImpl: mockFetch,
  });
  assert.deepEqual(emptyRes, { sent: false, channels: [] });

  const res = await sendFactoryAlert({
    event: "deploy_failed_paused",
    repo: "Tanver-Hasan/sigilen",
    title: "Deploy paused",
    detail: "Cloudflare quota exceeded",
    url: "https://github.com/Tanver-Hasan/sigilen/actions/runs/1",
    env: {
      FACTORY_SLACK_WEBHOOK_URL: "https://hooks.slack.test/abc",
      FACTORY_DISCORD_WEBHOOK_URL: "https://discord.test/api/webhooks/1",
      FACTORY_ALERT_WEBHOOK_URL: "https://alerts.example.test/hook",
    },
    fetchImpl: mockFetch,
  });

  assert.equal(res.sent, true);
  assert.deepEqual(res.channels.sort(), ["discord", "slack", "webhook"]);
  assert.equal(calls.length, 3);
  assert.match(calls[0].body.text, /Deploy paused/);
  assert.match(calls[1].body.content, /Deploy paused/);
  assert.equal(calls[2].body.event, "deploy_failed_paused");
});

test("LessonsAndEvalsStore.getEvalSummary returns per-model scorecards", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vx-evals-"));
  try {
    const store = new LessonsAndEvalsStore(path.join(tmpDir, "lessons.json"));
    assert.deepEqual(store.getEvalSummary().byModel, []);

    store.recordEvalRun({
      repo: "Tanver-Hasan/sigilen",
      issueNumber: 101,
      outcome: "pr_open",
      driver: "claude",
      model: "opus",
      gateARetries: 0,
      gateBCycles: 1,
      gateBDefectsCaught: 0,
      durationMs: 120_000,
    });
    store.recordEvalRun({
      repo: "Tanver-Hasan/sigilen",
      issueNumber: 102,
      outcome: "pr_open",
      driver: "antigravity",
      model: "gemini-4-neon-high",
      gateARetries: 1,
      gateBCycles: 2,
      gateBDefectsCaught: 2,
      durationMs: 240_000,
    });

    const summary = store.getEvalSummary();
    assert.equal(summary.byModel.length, 2);
    assert.equal(summary.byModel[0].key, "claude/opus");
    assert.equal(summary.byModel[0].firstPassRatePct, 100);
    assert.equal(summary.byModel[1].key, "antigravity/gemini-4-neon-high");
    assert.equal(summary.byModel[1].firstPassRatePct, 0);
    assert.equal(summary.byModel[1].defectsCaught, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("formatGithubSnapshotForPlanner renders epics, orphan issues, and parenting style", () => {
  const md = formatGithubSnapshotForPlanner({
    fetchedAt: "2026-11-26T17:30:00Z",
    parentingStyle: "GitHub native sub-issues",
    epics: [
      {
        number: 1128,
        title: "Epic: Zero-Trust",
        labels: ["epic"],
        progress: { total: 10, completed: 3, percentCompleted: 30 },
        subIssueNumbers: [1130],
      },
    ],
    openIssues: [
      { number: 1130, title: "Linked task", state: "OPEN", labels: ["P1"], parentEpic: 1128 },
      { number: 1202, title: "Orphan task", state: "OPEN", labels: ["chore"], parentEpic: null },
    ],
    orphanOpenIssues: [
      { number: 1202, title: "Orphan task", state: "OPEN", labels: ["chore"], parentEpic: null },
    ],
    recentClosedOrphans: [],
  });

  assert.match(md, /#1128.*3\/10, 30%/);
  assert.match(md, /WITHOUT a Parent Epic \(1\)/);
  assert.match(md, /#1202.*Orphan task/);
  assert.match(md, /#1130.*\(parent: #1128\)/);
});

test("buildWorkerAuthEnv forwards GH_TOKEN only when allowGithubCli is true, never as an argv value", () => {
  const env = { GH_TOKEN: "ghp_test_token_123", WORKER_ANTHROPIC_API_KEY: "sk-worker", ANTHROPIC_API_KEY: "sk-director" };
  const defaults = buildWorkerAuthEnv(env);
  assert.equal(defaults.args.some((a) => a.includes("GH_TOKEN")), false);
  assert.equal(defaults.env.ANTHROPIC_API_KEY, "sk-worker");

  const chat = buildWorkerAuthEnv(env, { allowGithubCli: true });
  assert.ok(chat.args.includes("GH_TOKEN"));
  assert.ok(chat.args.includes("GITHUB_TOKEN"));
  assert.equal(chat.env.GITHUB_TOKEN, "ghp_test_token_123");
  assert.equal(chat.args.some((a) => /ghp_|sk-/.test(a)), false, "secret values stay out of docker argv");

  // Cursor & Antigravity allow non-interactive gh CLI execution when allowGithubCli=true even with readOnly=true
  assert.equal(buildCursorInvocation({ prompt: "hi", readOnly: true, allowGithubCli: false }).args.includes("--force"), false);
  assert.equal(buildCursorInvocation({ prompt: "hi", readOnly: true, allowGithubCli: true }).args.includes("--force"), true);
  assert.equal(buildAntigravityInvocation({ prompt: "hi", readOnly: true, allowGithubCli: false }).args.includes("--dangerously-skip-permissions"), false);
  assert.equal(buildAntigravityInvocation({ prompt: "hi", readOnly: true, allowGithubCli: true }).args.includes("--dangerously-skip-permissions"), true);
});

test("findInterruptedResumableIssues prioritizes non-running gate_a_passed & implementing items over new work", () => {
  const fakeState = {
    listItems: () => [
      { repo: "Tanver-Hasan/sigilen", issueNumber: 1150, stage: "implementing", updatedAt: "2026-11-26T17:00:00Z" },
      { repo: "Tanver-Hasan/sigilen", issueNumber: 1163, stage: "gate_a_passed", updatedAt: "2026-11-26T17:05:00Z" },
      { repo: "Tanver-Hasan/sigilen", issueNumber: 1160, stage: "implementing", updatedAt: "2026-11-26T17:10:00Z" },
    ],
  };
  const issues = [
    { number: 1150, state: "OPEN", labels: ["factory:in-progress"], hasOpenPr: false },
    { number: 1163, state: "OPEN", labels: ["factory:in-progress"], hasOpenPr: false },
    { number: 1160, state: "OPEN", labels: ["factory:in-progress"], hasOpenPr: false },
  ];
  // 1160 is actively running -> should be excluded; 1163 (gate_a_passed) should come before 1150 (implementing)
  const resumable = findInterruptedResumableIssues({
    repoFull: "Tanver-Hasan/sigilen",
    issues,
    state: fakeState,
    labelsConfig: { blocked: "factory:blocked", needsApproval: "needs-owner-approval" },
    activePipelineIssues: new Set([1160]),
  });
  assert.deepEqual(
    resumable.map((i) => i.number),
    [1163, 1150]
  );
});

test("acquireSandboxSlot enforces hard global container concurrency limit", async () => {
  const r1 = await acquireSandboxSlot(2);
  const r2 = await acquireSandboxSlot(2);
  let thirdAcquired = false;
  const p3 = acquireSandboxSlot(2).then((rel) => {
    thirdAcquired = true;
    return rel;
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(thirdAcquired, false);

  r1();
  const r3 = await p3;
  assert.equal(thirdAcquired, true);
  r2();
  r3();
});

test("runRollingWorkerPool defers needs_owner_approval and immediately starts a new item", async () => {
  const queue = [{ number: 1 }, { number: 2 }];
  const started = [];
  const { results } = await runRollingWorkerPool({
    maxParallel: 1,
    maxItems: 1,
    claimNext: async () => {
      const next = queue.shift();
      return next ? { issue: next, driver: "cursor" } : null;
    },
    runTask: async ({ issue }) => {
      started.push(issue.number);
      if (issue.number === 1) return { status: "needs_owner_approval", issue: 1 };
      return { status: "pr_open", issue: 2 };
    },
  });

  assert.deepEqual(started, [1, 2]);
  assert.equal(results.length, 2);
  assert.equal(results[0].status, "needs_owner_approval");
  assert.equal(results[1].status, "pr_open");
});

test("combineSecurityVerdicts preserves reviewer summary and synthesizes defect on FAIL with 0 defects", () => {
  const combined = combineSecurityVerdicts([
    {
      driver: "antigravity",
      model: "gemini-4-neon-high",
      verdict: {
        verdict: "FAIL",
        summary: "Missing tenant isolation assertion in dead-letter handler",
        criteria: [{ criterion: "Tests pass", status: "PASS", evidence: "ok" }],
        defects: [],
      },
    },
  ]);

  assert.equal(combined.verdict, "FAIL");
  assert.match(combined.summary, /Missing tenant isolation assertion/);
  assert.equal(combined.defects.length, 1);
  assert.match(combined.defects[0].issue, /Missing tenant isolation assertion/);
});

test("deferred items stay out of the interrupted queue until an engineer returns them", () => {
  const items = [
    { repo: "Tanver-Hasan/sigilen", issueNumber: 1160, stage: "implementing", updatedAt: "2026-11-26T17:10:00Z", deferred: true },
    { repo: "Tanver-Hasan/sigilen", issueNumber: 1144, stage: "implementing", updatedAt: "2026-11-26T17:00:00Z" },
    { repo: "Tanver-Hasan/sigilen", issueNumber: 1147, stage: "gate_a_passed", updatedAt: "2026-11-26T16:00:00Z" },
  ];
  const issues = items.map((item) => ({
    number: item.issueNumber,
    state: "OPEN",
    labels: [],
    hasOpenPr: false,
  }));
  const resumable = findInterruptedResumableIssues({
    repoFull: "Tanver-Hasan/sigilen",
    issues,
    state: { listItems: () => items },
    activePipelineIssues: new Set(),
  });
  assert.deepEqual(resumable.map((issue) => issue.number), [1147, 1144]);
  assert.deepEqual(
    selectBootResumeItems(items, 4).map((item) => item.issueNumber),
    [1147, 1144]
  );
});

test("a merged deploy frees capacity for the next backlog claim", () => {
  assert.equal(deployFreesCapacity([{ action: "deployed", issue: 1142 }]), true);
  assert.equal(deployFreesCapacity([{ action: "ci_pending", issue: 1162 }]), false);
});
