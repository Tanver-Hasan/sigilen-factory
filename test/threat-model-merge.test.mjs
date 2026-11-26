import assert from "node:assert/strict";
import test from "node:test";
import { mergeThreatModelJson } from "../src/threat-model-merge.mjs";

const BASE_MODEL = {
  version: 1,
  title: "VerifyX Threat Model",
  reviewed: "2026-11-20",
  scope: "OAuth 2.0 + OIDC",
  sources: [{ id: "rfc9700", title: "RFC 9700", url: "https://rfc.example/9700" }],
  boundaries: [{ id: "TB1", name: "User Agent", description: "Browser" }],
  components: [{ id: "server", name: "Server", boundaries: ["TB1"], paths: ["packages/server"] }],
  surfaces: [{ component: "server", routes: ["/authorize", "/token"] }],
  dynamicRoutes: [{ expression: "/agt/*", component: "gateway", definedIn: "index.ts" }],
  threats: [
    {
      id: "TM-001",
      title: "Token replay",
      status: "mitigated",
      controls: ["PKCE"],
      tests: ["auth.test.ts"],
      gaps: ["Missing nonce check"],
    },
  ],
};

test("mergeThreatModelJson combines independent threat additions from PR and main", () => {
  const ours = structuredClone(BASE_MODEL);
  ours.reviewed = "2026-11-25";
  ours.threats.push({ id: "TM-002", title: "PR Threat", status: "open", controls: [], tests: [], gaps: [] });

  const theirs = structuredClone(BASE_MODEL);
  theirs.reviewed = "2026-11-26";
  theirs.threats.push({ id: "TM-003", title: "Main Threat", status: "open", controls: [], tests: [], gaps: [] });
  theirs.surfaces[0].routes.push("/jwks");

  const res = mergeThreatModelJson(BASE_MODEL, ours, theirs);
  assert.equal(res.ok, true);
  assert.equal(res.merged.reviewed, "2026-11-26");
  const ids = res.merged.threats.map((t) => t.id);
  assert.deepEqual(ids, ["TM-001", "TM-003", "TM-002"]);
  assert.deepEqual(res.merged.surfaces[0].routes, ["/authorize", "/token", "/jwks"]);
  assert.equal(res.stats.addedFromMain, 1);
  assert.equal(res.stats.addedFromPr, 1);
});

test("mergeThreatModelJson merges list fields on the same threat id without losing controls or tests", () => {
  const ours = structuredClone(BASE_MODEL);
  ours.threats[0].controls.push("DPoP");
  ours.threats[0].tests.push("dpop.test.ts");

  const theirs = structuredClone(BASE_MODEL);
  theirs.threats[0].controls.push("mTLS");
  theirs.threats[0].gaps = []; // main fixed the gap

  const res = mergeThreatModelJson(BASE_MODEL, ours, theirs);
  assert.equal(res.ok, true);
  assert.deepEqual(res.merged.threats[0].controls, ["PKCE", "DPoP", "mTLS"]);
  assert.deepEqual(res.merged.threats[0].tests, ["auth.test.ts", "dpop.test.ts"]);
  assert.deepEqual(res.merged.threats[0].gaps, []);
  assert.equal(res.stats.mergedBoth, 1);
});

test("mergeThreatModelJson fails closed on conflicting scalar edits to the same threat", () => {
  const ours = structuredClone(BASE_MODEL);
  ours.threats[0].status = "open";

  const theirs = structuredClone(BASE_MODEL);
  theirs.threats[0].status = "accepted";

  const res = mergeThreatModelJson(BASE_MODEL, ours, theirs);
  assert.equal(res.ok, false);
  assert.match(res.reason, /conflicting_scalar:threats:TM-001\.status/);
});

