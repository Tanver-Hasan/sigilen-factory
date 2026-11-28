import assert from "node:assert/strict";
import test from "node:test";
import { classifyBlock, rankDriversByEvidence, summarizeAttempts } from "../src/evals.mjs";

const run = (driver, outcome, extra = {}) => ({ outcome, roles: { implementer: { driver, model: "m" } }, tier: "high", ...extra });

test("blocks record why: factory failures vs code failures", () => {
  assert.deepEqual(classifyBlock("The implementer was stopped because the same tool call kept repeating (a loop) (last CLI: cursor)"), { blockClass: "factory", blockKind: "loop" });
  assert.deepEqual(classifyBlock("Every implementer CLI is rate-limited / cooling down"), { blockClass: "factory", blockKind: "cli_paused" });
  assert.deepEqual(classifyBlock("Gate A failed (affected-test) after 3 fix retries"), { blockClass: "code", blockKind: "gate_a" });
  assert.deepEqual(classifyBlock("Independent Verifier rejected after 2 cycles: ### Independent Verification (wiring-check / deterministic-0-token)"), { blockClass: "code", blockKind: "wiring" });
  assert.deepEqual(classifyBlock("Independent Verifier rejected after 2 cycles: ### Independent Verification (cursor / grok)"), { blockClass: "code", blockKind: "gate_b" });
  assert.deepEqual(classifyBlock("The issue text contains what looks like a secret"), { blockClass: "owner", blockKind: "owner_decision" });
  assert.deepEqual(classifyBlock("something new"), { blockClass: "unknown", blockKind: "unknown" });
});

test("model scores leave out factory failures; the summary counts blocks by kind", () => {
  const attempts = [run("claude", "merged"), run("claude", "blocked", { blockClass: "factory", blockKind: "loop" }), run("claude", "blocked", { blockClass: "factory", blockKind: "cli_paused" })];
  const s = summarizeAttempts(attempts, { minRuns: 1 });
  assert.equal(s.byModel[0].runs, 1, "two factory failures are not decisions about the code");
  assert.equal(s.byModel[0].factoryBlocked, 2);
  assert.deepEqual(s.blockedByKind, { loop: 1, cli_paused: 1 });
});

test("quality floor: a CLI under 20% ship rate over 15+ runs is not first for complex issues, even with no rival data", () => {
  const attempts = [...Array.from({ length: 2 }, () => run("cursor", "merged")), ...Array.from({ length: 16 }, () => run("cursor", "blocked", { blockClass: "code", blockKind: "gate_b" }))];
  assert.deepEqual(rankDriversByEvidence(attempts, { candidates: ["cursor", "claude", "antigravity"], tier: "high" }), ["claude", "antigravity", "cursor"]);
  assert.deepEqual(rankDriversByEvidence(attempts, { candidates: ["cursor", "claude"], tier: "fast" }), ["cursor", "claude"], "simple issues may still use it");
  const paused = [...Array.from({ length: 2 }, () => run("cursor", "merged")), ...Array.from({ length: 16 }, () => run("cursor", "blocked", { blockClass: "factory", blockKind: "cli_paused" }))];
  assert.deepEqual(rankDriversByEvidence(paused, { candidates: ["cursor", "claude"], tier: "high" }), ["cursor", "claude"], "factory failures do not count against it");
});
