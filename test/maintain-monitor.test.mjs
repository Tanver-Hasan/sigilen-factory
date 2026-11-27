import assert from "node:assert/strict";
import test from "node:test";
import { isProbeConfigProblem, runMaintainCheck } from "../src/maintain.mjs";
import { installFakeGh } from "./helpers/fake-gh.mjs";

const bands = { maxLatencyMs: 2500, services: [{ name: "svc-500", enabled: true }, { name: "svc-404", enabled: true }] };
const validator = async ({ service }) =>
  service === "svc-404"
    ? { service, verdict: "FAIL", probes: [{ path: "/health", passed: false, detail: "Unexpected HTTP status 404 (expected 200/204)" }] }
    : { service, verdict: "FAIL", probes: [{ path: "/openapi.json", passed: false, detail: "Unexpected HTTP status 500 (expected 200)" }] };

test("the monitor files only after repeated real breaches, never for a misconfigured health probe, with per-probe evidence", async () => {
  const fake = installFakeGh({});
  try {
    const run = () => runMaintainCheck({ repoConfig: { owner: "o", name: "r" }, autoCreateIssues: true, bands, validator });
    await run();
    await run();
    assert.equal(fake.calls().filter((c) => c[0] === "issue" && c[1] === "create").length, 0, "two breaches in a row: not yet");
    await run();
    const created = fake.calls().filter((c) => c[0] === "issue" && c[1] === "create");
    assert.equal(created.length, 1, "third breach in a row files one issue, only for the real failure");
    assert.ok(created[0].join(" ").includes("svc-500") && created[0].join(" ").includes("Unexpected HTTP status 500"), "evidence names the failing probe");
    assert.equal(isProbeConfigProblem({ report: await validator({ service: "svc-404" }) }), true);
  } finally {
    fake.restore();
  }
});
