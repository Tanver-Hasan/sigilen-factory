import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { useGlobalVirtualStore } from "../src/drivers/sandbox.mjs";
import { runMaintainCheck } from "../src/maintain.mjs";
import { warmDependencyStore } from "../src/orchestrator.mjs";

test("pnpm's global virtual store turns on by itself for pnpm 11+ repos", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-gvs-"));
  const prev = process.env.FACTORY_PNPM_GLOBAL_VIRTUAL_STORE;
  try {
    delete process.env.FACTORY_PNPM_GLOBAL_VIRTUAL_STORE;
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ packageManager: "pnpm@12.21.0" }));
    assert.equal(useGlobalVirtualStore(dir), true);
    process.env.FACTORY_PNPM_GLOBAL_VIRTUAL_STORE = "false";
    assert.equal(useGlobalVirtualStore(dir), false, "an explicit false wins");
  } finally {
    if (prev === undefined) delete process.env.FACTORY_PNPM_GLOBAL_VIRTUAL_STORE;
    else process.env.FACTORY_PNPM_GLOBAL_VIRTUAL_STORE = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the package store is warmed once per lockfile change", async () => {
  const reposDir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-warm-"));
  fs.mkdirSync(path.join(reposDir, "r"));
  fs.writeFileSync(path.join(reposDir, "r", "pnpm-lock.yaml"), "lockfileVersion: 9\n");
  const calls = [];
  const runner = async (args) => (calls.push(args.shellCmd), { code: 0 });
  const args = { config: { runtime: { reposDir } }, repoConfig: { owner: "o", name: "r", installCmd: "vp install" }, runner };
  try {
    assert.equal(await warmDependencyStore(args), true);
    assert.equal(await warmDependencyStore(args), false, "same lockfile: nothing to do");
    fs.writeFileSync(path.join(reposDir, "r", "pnpm-lock.yaml"), "lockfileVersion: 9\n# changed\n");
    assert.equal(await warmDependencyStore(args), true, "lockfile changed: warm again");
    assert.deepEqual(calls, ["vp install", "vp install"]);
  } finally {
    fs.rmSync(reposDir, { recursive: true, force: true });
  }
});

test("post-deploy probes run in parallel, so the check takes as long as the slowest probe", async () => {
  const started = Date.now();
  const report = await runMaintainCheck({
    repoConfig: { owner: "o", name: "r" },
    autoCreateIssues: false,
    bands: { maxLatencyMs: 5000, services: Array.from({ length: 6 }, (_, i) => ({ name: `svc${i}`, enabled: true })) },
    validator: async ({ service }) => (await new Promise((r) => setTimeout(r, 300)), { service, verdict: "PASS", probes: [] }),
  }).catch((err) => ({ error: err.message }));
  assert.ok(!report.error, report.error);
  assert.equal(report.reports.length, 6);
  assert.ok(Date.now() - started < 1200, `took ${Date.now() - started}ms; 6 sequential probes would take 1800ms+`);
});
