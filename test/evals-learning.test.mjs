import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { selectDistributedDrivers } from "../src/drivers/index.mjs";
import {
  extractLessonMetadata,
  LessonsAndEvalsStore,
  sanitizeLessonRule,
} from "../src/lessons.mjs";

test("sanitizeLessonRule strips ANSI codes and reviewer tags", () => {
  const cleaned = sanitizeLessonRule(
    "\u001b[90mstderr\u001b[2m | [antigravity/gemini-4-neon-high] packages/management/src/lib/tenant-event-log.ts: avoid module state"
  );
  assert.equal(
    cleaned,
    "stderr | packages/management/src/lib/tenant-event-log.ts: avoid module state"
  );
});

test("LessonsAndEvalsStore merges near-duplicates, tags packages, and ranks scoped lessons first", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vx-learn-"));
  try {
    const store = new LessonsAndEvalsStore(path.join(tmpDir, "lessons.json"));
    store.addLesson("Tanver-Hasan/VerifyX", {
      source: "gate_b",
      rule: "packages/management/src/lib/tenant-event-log.ts: deliveryQueues is module-level mutable state shared across concurrent Worker isolate requests",
      issueNumber: 1144,
    });
    store.addLesson("Tanver-Hasan/VerifyX", {
      source: "gate_b",
      rule: "packages/management/src/lib/tenant-event-log.ts: module-level deliveryQueues mutable state shared across concurrent Worker isolate requests",
      issueNumber: 1145,
    });
    store.addLesson("Tanver-Hasan/VerifyX", {
      source: "gate_b",
      rule: "packages/management/src/lib/tenant-event-log.ts: deliveryQueues mutable state shared across concurrent Worker isolate requests",
      issueNumber: 1146,
    });
    store.addLesson("Tanver-Hasan/VerifyX", {
      source: "gate_a:lint",
      rule: "packages/console/src/App.tsx: remove unused React import before finishing",
      issueNumber: 1150,
    });

    const lessons = store.listLessons("Tanver-Hasan/VerifyX");
    assert.equal(lessons.length, 2);
    const mgmtRule = lessons.find((l) => l.packages.includes("management"));
    assert.ok(mgmtRule);
    assert.equal(mgmtRule.count, 3);
    assert.equal(store.getGraduationCandidates("Tanver-Hasan/VerifyX").length, 1);

    // Console-scoped issue should rank the console lesson ahead of the management lesson
    const consolePrompt = store.formatLessonsPromptBlock("Tanver-Hasan/VerifyX", {
      packages: ["console"],
      domains: ["ui-console"],
    });
    assert.ok(consolePrompt.split("\n")[0].includes("packages/console"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("LessonsAndEvalsStore tracks full-lifecycle shipRatePct & blocked counts and guides model routing", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vx-eval-route-"));
  try {
    const store = new LessonsAndEvalsStore(path.join(tmpDir, "lessons.json"));
    store.recordEvalRun({ repo: "Tanver-Hasan/VerifyX", issueNumber: 1, outcome: "pr_open", driver: "cursor", model: "grok-4.7-high" });
    store.recordEvalRun({ repo: "Tanver-Hasan/VerifyX", issueNumber: 2, outcome: "deployed", driver: "cursor", model: "grok-4.7-high" });
    store.recordEvalRun({ repo: "Tanver-Hasan/VerifyX", issueNumber: 3, outcome: "blocked", driver: "antigravity", model: "gemini-4-neon-high" });
    store.recordEvalRun({ repo: "Tanver-Hasan/VerifyX", issueNumber: 4, outcome: "blocked", driver: "antigravity", model: "gemini-4-neon-high" });

    const summary = store.getEvalSummary();
    assert.equal(summary.totalRuns, 4);
    assert.equal(summary.shipped, 2);
    assert.equal(summary.blocked, 2);
    assert.equal(summary.shipRatePct, 50);

    const { assignments } = selectDistributedDrivers({
      config: {
        runtime: {
          implementerDriver: "antigravity",
          implementerFailover: "cursor",
        },
      },
      state: {
        data: {
          driverHealth: {
            antigravity: { status: "healthy" },
            cursor: { status: "healthy" },
          },
        },
      },
      count: 1,
      activeDriverCounts: { antigravity: 0, cursor: 0 },
      evalScorecards: summary.byModel,
    });
    assert.equal(assignments[0].primary, "cursor");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("extractLessonMetadata detects packages and domains accurately", () => {
  const meta = extractLessonMetadata("packages/control-plane/src/d1.ts migration violates Worker isolate");
  assert.ok(meta.packages.includes("control-plane"));
  assert.ok(meta.domains.includes("d1-migrations"));
  assert.ok(meta.domains.includes("cloudflare-workers"));
});
