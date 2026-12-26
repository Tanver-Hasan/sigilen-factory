import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SIGILEN_SERVICES, resolveServiceSpec } from "../src/deploy-check.mjs";
import { LessonsAndEvalsStore } from "../src/lessons.mjs";
import { loadControlBands, runMaintainCheck } from "../src/maintain.mjs";
import { buildPlannerRuntimeConfig, checkIssueReadiness } from "../src/planner.mjs";
import { classifyDeployFailure } from "../src/shepherd.mjs";

test("checkIssueReadiness passes well-specified issues and flags missing criteria or open questions", () => {
  const good = checkIssueReadiness({
    body: "## Context\nFull details here with exact file paths.\n\n## Acceptance criteria\n- [ ] Works end-to-end\n- [ ] Has tests",
  });
  assert.equal(good.ready, true);
  assert.deepEqual(good.warnings, []);

  const bad = checkIssueReadiness({
    body: "Please decide: should we use D1 or Workflows? TBD",
  });
  assert.equal(bad.ready, false);
  assert.ok(bad.warnings.includes("missing_acceptance_criteria"));
  assert.ok(bad.warnings.includes("unresolved_design_questions"));
});

test("LessonsAndEvalsStore deduplicates lessons and computes first-pass eval metrics", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-lsn-"));
  const store = new LessonsAndEvalsStore(path.join(tmpDir, "lessons.json"));

  store.addLesson("Tanver-Hasan/sigilen", {
    source: "gate_b",
    rule: "Always update threat model when touching auth handlers",
    issueNumber: 537,
  });
  store.addLesson("Tanver-Hasan/sigilen", {
    source: "gate_b",
    rule: "Always update threat model when touching auth handlers",
    issueNumber: 539,
  });

  const lessons = store.listLessons("Tanver-Hasan/sigilen");
  assert.equal(lessons.length, 1);
  assert.equal(lessons[0].count, 2);
  assert.ok(store.formatLessonsPromptBlock("Tanver-Hasan/sigilen").includes("x2"));

  store.recordEvalRun({
    repo: "Tanver-Hasan/sigilen",
    issueNumber: 537,
    outcome: "pr_open",
    gateARetries: 0,
    gateBCycles: 1,
    gateBDefectsCaught: 0,
    durationMs: 60_000,
  });
  store.recordEvalRun({
    repo: "Tanver-Hasan/sigilen",
    issueNumber: 539,
    outcome: "pr_open",
    gateARetries: 1,
    gateBCycles: 2,
    gateBDefectsCaught: 3,
    durationMs: 120_000,
  });

  const summary = store.getEvalSummary();
  assert.equal(summary.totalRuns, 2);
  assert.equal(summary.shipped, 2);
  assert.equal(summary.firstPassRatePct, 50);
  assert.equal(summary.totalGateBDefectsCaught, 3);
  assert.equal(summary.avgDurationSec, 90);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("loadControlBands parses config/bands.yaml and runMaintainCheck detects breaches", async () => {
  const bands = loadControlBands();
  assert.equal(bands.repo, "Sigilen");
  assert.ok(bands.maxLatencyMs > 0);
  assert.ok(bands.services.length >= 1);

  const res = await runMaintainCheck({
    bands: {
      repo: "Sigilen",
      maxLatencyMs: 5000,
      requireHttpsHsts: true,
      services: [
        { name: "platform-idp", enabled: true },
        { name: "control-plane", enabled: true },
      ],
    },
    autoCreateIssues: false,
    validator: async ({ service }) =>
      service === "platform-idp"
        ? { service, verdict: "PASS", probes: [] }
        : { service, verdict: "FAIL", error: "502 Bad Gateway", probes: [] },
  });

  assert.equal(res.ok, false);
  assert.equal(res.breaches.length, 1);
  assert.equal(res.breaches[0].service, "control-plane");
});

test("enabled control-band names resolve to live Sigilen probe targets", () => {
  const bands = loadControlBands();
  const names = bands.services.filter((svc) => svc.enabled).map((svc) => svc.name);
  assert.deepEqual(names, ["platform-idp", "customer-cp", "customer-console"]);
  const expectedOrigins = {
    "platform-idp": "https://accounts.hq.sigilen.com",
    "customer-cp": "https://api.sigilen.com",
    "customer-console": "https://console.sigilen.com",
  };
  for (const name of names) {
    const spec = resolveServiceSpec({ service: name, tenant: null });
    assert.equal(spec.origin, expectedOrigins[name]);
  }
  const retiredHosts = ["tanver.xyz", "idp.sigilen.com", "dashboard.sigilen.com", "agt.sigilen.com"];
  for (const [name, svc] of Object.entries(SIGILEN_SERVICES)) {
    for (const host of retiredHosts) {
      assert.equal(
        svc.origin.includes(host),
        false,
        `service "${name}" must not point to retired host "${host}" (${svc.origin})`
      );
    }
  }
});

test("classifyDeployFailure distinguishes auth/subscription, transient, and code/config deploy errors", () => {
  assert.equal(
    classifyDeployFailure("Error: CLOUDFLARE_API_TOKEN is invalid or subscription quota exceeded").category,
    "auth_or_quota"
  );
  assert.equal(
    classifyDeployFailure("HTTP 502 Bad Gateway: upstream connection reset (ECONNRESET)").category,
    "transient"
  );
  assert.equal(
    classifyDeployFailure("✘ [ERROR] Worker bundle exceeds 10 MiB compressed size limit in wrangler.toml").category,
    "code_or_config"
  );
});

test("buildPlannerRuntimeConfig prioritizes cursor grok-4.7-xhigh fallback when claude is in cooldown", () => {
  const cfg = {
    runtime: {
      implementerDriver: "claude",
      models: {
        claude: { high: "opus" },
        cursor: { high: "grok-4.7-high" },
        antigravity: { high: "gemini-4-neon-high" },
        devin: { high: "default" },
      },
    },
  };
  const resolved = buildPlannerRuntimeConfig(cfg, "auto");
  assert.equal(resolved.plannerDriver, "claude");
  assert.equal(resolved.fallbackDriver, "cursor");
  assert.equal(resolved.fallbackModel, "grok-4.7-xhigh");
  assert.equal(resolved.plannerConfig.runtime.models.cursor.high, "grok-4.7-xhigh");
  assert.ok(resolved.plannerConfig.runtime.verifierFailover.startsWith("cursor,"));
});

