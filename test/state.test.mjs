import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { computeDiffHash, resolveResumeStage, selectBootResumeItems } from "../src/orchestrator.mjs";
import { openStateStore, StateStore } from "../src/state.mjs";

test("StateStore persists checkpoints atomically and tracks cooldown expiration", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-state-"));
  const file = path.join(tmpDir, "state.json");

  const store1 = new StateStore(file);
  store1.upsertItem("Tanver-Hasan/VerifyX", 1137, { stage: "gate_a_passed", prNumber: 1200 });
  store1.setDriverCooldown("claude", new Date(Date.now() + 60_000).toISOString(), "rate_limit");

  const store2 = new StateStore(file);
  const item = store2.getItem("Tanver-Hasan/VerifyX", 1137);
  assert.equal(item.stage, "gate_a_passed");
  assert.equal(item.prNumber, 1200);
  assert.equal(store2.isDriverCoolingDown("claude"), true);
  assert.equal(store2.isDriverCoolingDown("claude", Date.now() + 120_000), false);

  assert.deepEqual(store2.clearDriverCooldowns(["missing"]), []);
  assert.deepEqual(store2.clearDriverCooldowns(["claude"]), ["claude"]);
  assert.equal(store2.isDriverCoolingDown("claude"), false);
  const store3 = new StateStore(file);
  assert.equal(store3.isDriverCoolingDown("claude"), false);

  store2.resetItem("Tanver-Hasan/VerifyX", 1137);
  assert.equal(store2.getItem("Tanver-Hasan/VerifyX", 1137), null);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("resolveResumeStage jumps straight to gate_b on matching diff hash and respects new approvals", () => {
  const hash = computeDiffHash("diff --git a/foo.ts b/foo.ts\n+const x = 1;");
  assert.equal(
    resolveResumeStage({
      resumed: true,
      existingItem: { stage: "gate_a_passed", gateADiffHash: hash, implCompleted: true },
      currentDiffHash: hash,
      changedFilesCount: 1,
    }),
    "gate_b"
  );
  assert.equal(
    resolveResumeStage({
      resumed: true,
      existingItem: { stage: "gate_a_passed", gateADiffHash: hash, implCompleted: true },
      currentDiffHash: computeDiffHash("changed diff"),
      changedFilesCount: 1,
    }),
    "gate_a"
  );
  assert.equal(
    resolveResumeStage({
      resumed: true,
      existingItem: { stage: "approved", gateADiffHash: hash, implCompleted: true },
      currentDiffHash: hash,
      changedFilesCount: 1,
    }),
    "implementing"
  );
});

test("resolveResumeStage skips Gate B verifier when gate_b_rework verdict matches diff hash", () => {
  const hash = computeDiffHash("diff --git a/a.ts b/a.ts\n+const y = 2;");
  const verdict = {
    verdict: "FAIL",
    summary: "5 defects found",
    criteria: [],
    defects: [{ severity: "major", file: "a.ts", line: 1, issue: "Missing check" }],
  };

  assert.equal(
    resolveResumeStage({
      resumed: true,
      existingItem: {
        stage: "gate_b_rework",
        gateBDiffHash: hash,
        gateBVerdict: verdict,
        implCompleted: true,
      },
      currentDiffHash: hash,
      changedFilesCount: 1,
    }),
    "gate_b_rework"
  );

  // If the fixer already modified files before restart, diff hash changes -> re-run Gate A
  assert.equal(
    resolveResumeStage({
      resumed: true,
      existingItem: {
        stage: "gate_b_rework",
        gateBDiffHash: hash,
        gateBVerdict: verdict,
        implCompleted: true,
      },
      currentDiffHash: computeDiffHash("fixer edited files"),
      changedFilesCount: 1,
    }),
    "gate_a"
  );

  // Boot resume prioritizes gate_b_rework ahead of gate_a_passed and implementing
  const resumed = selectBootResumeItems(
    [
      { issueNumber: 1, stage: "implementing", updatedAt: "2026-11-27T01:00:00Z" },
      { issueNumber: 2, stage: "gate_a_passed", updatedAt: "2026-11-27T01:01:00Z" },
      { issueNumber: 3, stage: "gate_b_rework", updatedAt: "2026-11-27T00:59:00Z" },
    ],
    3
  );
  assert.deepEqual(
    resumed.map((i) => i.issueNumber),
    [3, 2, 1]
  );
});

test("openStateStore shares one store per state file so concurrent writers keep each other's updates", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-state-shared-"));
  const file = path.join(dir, "state.json");
  const routes = openStateStore(file);
  const tool = openStateStore(path.join(dir, ".", "state.json"));
  assert.equal(routes, tool);

  routes.upsertItem("o/r", 1, { stage: "pr_open" });
  tool.setDriverCooldown("claude", new Date(Date.now() + 60_000).toISOString(), "subscription_rate_limit");
  const onDisk = new StateStore(file);
  assert.equal(onDisk.getItem("o/r", 1).stage, "pr_open");
  assert.ok(onDisk.data.driverCooldowns.claude);
  onDisk.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("SQLite state imports the legacy JSON file once and keeps it as a .migrated backup", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-state-legacy-"));
  const file = path.join(dir, "state.json");
  fs.writeFileSync(
    file,
    JSON.stringify({ version: 1, driverCooldowns: { cursor: { until: "2999-01-01T00:00:00.000Z", reason: "x" } }, driverHealth: {}, items: { "o/r#9": { repo: "o/r", issueNumber: 9, stage: "pr_open" } } })
  );
  const store = new StateStore(file);
  assert.equal(store.getItem("o/r", 9).stage, "pr_open");
  assert.equal(store.isDriverCoolingDown("cursor"), true);
  assert.ok(fs.existsSync(path.join(dir, "state.db")));
  assert.ok(fs.existsSync(`${file}.migrated`) && !fs.existsSync(file));
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("separate processes (two connections) see each other's commits and never drop fields", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-state-multi-"));
  const file = path.join(dir, "state.json");
  const server = new StateStore(file);
  const cli = new StateStore(file);
  server.upsertItem("o/r", 1, { stage: "implementing" });
  assert.equal(cli.getItem("o/r", 1).stage, "implementing", "the CLI sees the server's commit");
  cli.upsertItem("o/r", 1, { prNumber: 42 });
  server.upsertItem("o/r", 1, { stage: "pr_open" });
  const merged = new StateStore(file).getItem("o/r", 1);
  assert.equal(merged.stage, "pr_open");
  assert.equal(merged.prNumber, 42, "the server's later write kept the CLI's field");
  assert.equal(server.rememberWebhookDelivery("d-1"), true);
  assert.equal(cli.rememberWebhookDelivery("d-1"), false, "dedupe is shared and persistent");
  server.close();
  cli.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("after a restart, leases of dead or earlier processes are dropped; a live process on this host keeps its lease", async () => {
  const fsMod = await import("node:fs");
  const osMod = await import("node:os");
  const pathMod = await import("node:path");
  const { StateStore: Store, LEASE_HOLDER, pidAlive } = await import("../src/state.mjs");
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "vf-orphan-lease-"));
  const state = new Store(pathMod.join(dir, "state.json"));
  try {
    const host = osMod.hostname();
    assert.match(LEASE_HOLDER, new RegExp(`:${process.pid}:[0-9a-f]{8}$`));
    assert.equal(pidAlive(process.pid), true);
    state.acquireLease("o/r", 1, LEASE_HOLDER); // held by this process now
    state.acquireLease("o/r", 2, `${host}:${process.pid}:0ldb00t0`); // an earlier start with the same pid (container restart)
    state.acquireLease("o/r", 3, `${host}:${process.pid}`); // the pre-upgrade holder format
    state.acquireLease("o/r", 4, `${host}:424242:aaaaaaaa`); // a dead process on this host
    state.acquireLease("o/r", 5, `${host}:515151:bbbbbbbb`); // a live CLI run on this host
    state.acquireLease("o/r", 6, "old-container:7:cccccccc"); // the container before it was recreated
    const cleared = state.clearOrphanLeases({ self: LEASE_HOLDER, isAlive: (pid) => pid === 515151 });
    assert.equal(cleared, 4);
    assert.equal(state.leaseHolder("o/r", 1), LEASE_HOLDER);
    assert.equal(state.leaseHolder("o/r", 5), `${host}:515151:bbbbbbbb`);
    for (const n of [2, 3, 4, 6]) assert.equal(state.leaseHolder("o/r", n), null, `lease on #${n} is released`);
  } finally {
    state.close();
    fsMod.rmSync(dir, { recursive: true, force: true });
  }
});
