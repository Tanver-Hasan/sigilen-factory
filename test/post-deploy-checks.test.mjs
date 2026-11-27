import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fetchCloudflareLatency, measureHttpProbe, runDuePostDeployChecks, runPostDeployChecks } from "../src/post-deploy-checks.mjs";
import { StateStore } from "../src/state.mjs";

const LATENCY = "Measured `/token` latency by region before and after for a newly provisioned APAC test tenant.";
const TOKEN_PROBE = {
  name: "/token on the APAC tenant",
  tenant: "apac",
  url: "https://{tenant}.verifyx.tanver.xyz/token",
  method: "POST",
  requests: 5,
  auth: { grant: "client_credentials", clientIdEnv: "T_ID", clientSecretEnv: "T_SECRET" },
};

test("a probe times the live endpoint with client credentials from the environment, and never reports the secret", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => (seen.push({ url, init }), new Response("{}", { status: 200 }));
  const res = await measureHttpProbe(TOKEN_PROBE, { tenants: { apac: "apac-test" }, env: { T_ID: "client", T_SECRET: "s3cret" }, fetchImpl });
  assert.equal(seen.length, 5);
  assert.equal(seen[0].url, "https://apac-test.verifyx.tanver.xyz/token");
  assert.match(seen[0].init.body, /grant_type=client_credentials/);
  assert.deepEqual(res.statuses, { 200: 5 });
  assert.ok(Number.isFinite(res.p50Ms) && Number.isFinite(res.p95Ms));
  assert.ok(!JSON.stringify(res).includes("s3cret"), "the secret is never part of the result");
  assert.match((await measureHttpProbe(TOKEN_PROBE, { tenants: {}, fetchImpl })).skipped, /no "apac" test tenant configured/);
  assert.match((await measureHttpProbe(TOKEN_PROBE, { tenants: { apac: "apac-test" }, env: {}, fetchImpl })).skipped, /missing T_ID/);
});

test("Cloudflare analytics give before/after Worker timings, falling back to the whole Worker if locations are unavailable", async () => {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.query.includes("coloCode") ? "colo" : "script");
    if (body.query.includes("coloCode")) return new Response(JSON.stringify({ errors: [{ message: "unknown field coloCode" }] }));
    const after = body.variables.start >= "2026-11-28T10:00";
    return new Response(JSON.stringify({ data: { viewer: { accounts: [{ workersInvocationsAdaptive: [{ dimensions: { scriptName: "verifyx-customer-auth" }, sum: { requests: 900 }, quantiles: { wallTimeP50: after ? 41000 : 63000, wallTimeP95: after ? 90000 : 140000, wallTimeP99: 200000 } }] }] } } }));
  };
  const res = await fetchCloudflareLatency({ cloudflare: { accountId: "acc", scripts: ["verifyx-customer-auth"] }, token: "t", deployedAt: "2026-11-28T10:00:00Z", windowMin: 30, fetchImpl });
  assert.equal(res.by, "Worker");
  assert.equal(res.before[0].wallP50Ms, 63);
  assert.equal(res.after[0].wallP50Ms, 41, "microseconds become milliseconds");
  assert.deepEqual([...new Set(calls)], ["colo", "script"]);
  assert.match((await fetchCloudflareLatency({ cloudflare: {}, token: "", deployedAt: "x" })).skipped, /not configured/);
});

function setup(itemExtra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-pd-"));
  const state = new StateStore(path.join(dir, "state.json"));
  const item = { repo: "o/r", issueNumber: 1160, prNumber: 1270, stage: "deployed", postDeployIssue: 1301, deferredChecks: [{ criterion: LATENCY }], postDeployCheck: { status: "pending", deployedAt: "2026-11-28T10:00:00Z", dueAt: "2026-11-28T10:30:00Z" }, ...itemExtra };
  state.upsertItem("o/r", 1160, item);
  const repoConfig = { owner: "o", name: "r", postDeploy: { probes: [] } };
  return { dir, state, item: state.getItem("o/r", 1160), repoConfig, config: { runtime: { reposDir: dir } }, done: () => (state.close(), fs.rmSync(dir, { recursive: true, force: true })) };
}

test("after-deploy checks are judged against the measurements; the post-deploy issue closes itself when they pass", async () => {
  for (const [status, closes] of [["PASS", true], ["INCONCLUSIVE", false]]) {
    const t = setup();
    const gh = { comments: [], closed: [] };
    try {
      const agent = async () => ({ ok: true, stdout: "```json\n" + JSON.stringify({ results: [{ criterion: LATENCY, status, measurement: "SIN p95 182 -> 121 ms", missing: status === "PASS" ? "" : "no APAC test tenant configured" }] }) + "\n```" });
      const res = await runPostDeployChecks({
        config: t.config, repoConfig: t.repoConfig, state: t.state, item: t.item, agent, fetchImpl: async () => new Response("{}"),
        gh: { commentOnIssue: async (_o, _n, num, body) => gh.comments.push([num, body]), closeIssue: async (_o, _n, num) => gh.closed.push(num) },
      });
      assert.equal(res.status, closes ? "passed" : "inconclusive");
      assert.equal(gh.comments[0][0], 1301, "results go on the post-deploy issue");
      assert.match(gh.comments[0][1], new RegExp(`After-deploy checks for #1160: ${closes ? "PASSED" : "INCONCLUSIVE"}`));
      assert.deepEqual(gh.closed, closes ? [1301] : []);
      assert.equal(t.state.getItem("o/r", 1160).postDeployCheck.status, res.status);
    } finally {
      t.done();
    }
  }
});

test("checks run only once they are due (enough post-deploy traffic), and only once", async () => {
  const t = setup();
  try {
    const ran = [];
    const run = async ({ item }) => (ran.push(item.issueNumber), { status: "passed" });
    assert.deepEqual(await runDuePostDeployChecks({ config: t.config, repoConfig: t.repoConfig, state: t.state, now: Date.parse("2026-11-28T10:10:00Z"), run }), []);
    await runDuePostDeployChecks({ config: t.config, repoConfig: t.repoConfig, state: t.state, now: Date.parse("2026-11-28T10:31:00Z"), run });
    assert.deepEqual(ran, [1160]);
    await runDuePostDeployChecks({ config: t.config, repoConfig: t.repoConfig, state: t.state, now: Date.parse("2026-11-28T11:00:00Z"), run });
    assert.deepEqual(ran, [1160], "not run twice");
  } finally {
    t.done();
  }
});
