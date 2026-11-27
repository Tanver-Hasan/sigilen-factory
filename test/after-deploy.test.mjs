import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { formatVerifierMarkdown, validateVerifierVerdict } from "../src/gates.mjs";
import { lintPlan } from "../src/plan-lint.mjs";
import { combineSecurityVerdicts } from "../src/security-gate.mjs";
import { openPostDeployCheck } from "../src/shepherd.mjs";
import { StateStore } from "../src/state.mjs";
import { installFakeGh } from "./helpers/fake-gh.mjs";

const LATENCY = "Measured `/token` latency by region before and after for a newly provisioned APAC test tenant.";

test("#1160: a live latency measurement no longer fails Gate B; it becomes an after-deploy check", () => {
  const verdict = validateVerifierVerdict({
    verdict: "FAIL",
    summary: "Solid, but no latency measurement.",
    criteria: [
      { criterion: "Tests: the hint is passed on creation and comes from the trusted path.", status: "PASS", evidence: "backend.test.ts:87" },
      { criterion: LATENCY, status: "FAIL", evidence: "No before/after measurement in the diff." },
      { criterion: "Threat model: no change to key handling (SG entries reviewed).", status: "PASS", evidence: "threats.json" },
    ],
    defects: [],
  });
  assert.equal(verdict.criteria[1].status, "DEFERRED");
  assert.deepEqual(verdict.deferred.map((d) => d.criterion), [LATENCY]);
  assert.match(formatVerifierMarkdown(verdict), /\*\*After deploy\*\*[\s\S]*Measured `\/token` latency/);
});

test("after-deploy is only for checks a live system can show; real defects and code criteria still fail", () => {
  const codeDeferred = validateVerifierVerdict({ verdict: "PASS", criteria: [{ criterion: "Tests cover the new hint", status: "DEFERRED" }], defects: [] });
  assert.equal(codeDeferred.verdict, "FAIL", "a code deliverable cannot be deferred");
  const withDefect = validateVerifierVerdict({
    verdict: "FAIL",
    criteria: [{ criterion: LATENCY, status: "DEFERRED" }],
    defects: [{ severity: "major", file: "token.ts", line: 1, issue: "Non-EU hint sent with jurisdiction('eu')", required_fix: "Drop the hint" }],
  });
  assert.equal(withDefect.verdict, "FAIL", "the jurisdiction defect still sends it back to the fixer");
  const latencyLogging = validateVerifierVerdict({ verdict: "FAIL", criteria: [{ criterion: "Add latency logging to /token", status: "FAIL" }], defects: [] });
  assert.equal(latencyLogging.verdict, "FAIL", "a code task that mentions latency is not deferred");
});

test("two verifiers: deferred + deferred stays after-deploy, deferred + fail is a fail", () => {
  const review = (status) => ({ driver: "d", model: "m", verdict: validateVerifierVerdict({ verdict: "PASS", criteria: [{ criterion: LATENCY, status }], defects: [] }) });
  const both = combineSecurityVerdicts([review("DEFERRED"), review("DEFERRED")]);
  assert.equal(both.criteria[0].status, "DEFERRED");
  assert.equal(both.verdict, "PASS", "an after-deploy criterion does not fail the combined verdict");
  assert.deepEqual(both.deferred.map((d) => d.criterion), [LATENCY]);
  const mixed = combineSecurityVerdicts([review("DEFERRED"), { driver: "d2", model: "m2", verdict: { verdict: "FAIL", criteria: [{ criterion: LATENCY, status: "FAIL" }], defects: [] } }]);
  assert.equal(mixed.criteria[0].status, "FAIL");
});

test("after deploy, the factory opens one post-deploy check issue for the owner", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-postdeploy-"));
  const fake = installFakeGh({});
  const state = new StateStore(path.join(dir, "state.json"));
  try {
    const item = { issueNumber: 1160, prNumber: 1270, deferredChecks: [{ criterion: LATENCY, evidence: "measure p95 in ap-southeast" }] };
    state.upsertItem("o/r", 1160, { repo: "o/r", ...item });
    const config = { labels: { needsApproval: "needs-owner-approval" } };
    const created = await openPostDeployCheck({ config, repoConfig: { owner: "o", name: "r" }, state, item });
    assert.equal(created.number, 999);
    const call = fake.calls().find((c) => c[0] === "issue" && c[1] === "create");
    assert.ok(call.join(" ").includes("Post-deploy check for #1160") && call.includes("needs-owner-approval"), "an owner task the factory will not pick up");
    assert.equal(await openPostDeployCheck({ config, repoConfig: { owner: "o", name: "r" }, state, item: state.getItem("o/r", 1160) }), null, "only once");
  } finally {
    state.close();
    fake.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("plan checks flag acceptance criteria that need a live system", () => {
  const { warnings } = lintPlan({
    epic: { title: "E" },
    subtasks: [{ id: "S1", title: "[P2] hints", labels: ["priority:P2"], body: `## Acceptance criteria\n- [ ] Tests pass\n- [ ] ${LATENCY}\n## Relevant files\n- \`src/a.ts\` (new)` }],
  });
  assert.ok(warnings.some((w) => /needs a live system/.test(w.message)));
});
