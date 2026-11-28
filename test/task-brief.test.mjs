import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkIssueReadiness } from "../src/planner.mjs";
import { BRIEF_MARKER, buildTaskBrief, formatBrief, groundBrief, normalizeBrief, taskBriefEnabled, withTaskBrief } from "../src/task-brief.mjs";

const RAW = {
  summary: "Organization invitations can be revoked by an admin; the route lives in packages/server/src/invitations.ts.",
  acceptance_criteria: ["DELETE /invitations/:id as an org admin returns 204 and marks the row revoked", "The same call with another tenant's id returns 404 and writes nothing"],
  tests: [{ file: "packages/server/src/invitations.test.ts", case: "rejects a cross-tenant id" }, { file: "", case: "dropped: no file" }],
  files: [
    { path: "packages/server/src/invitations.ts", symbol: "revokeInvitation", why: "add the route and the tenant check" },
    { path: "packages/server/src/made-up.ts", symbol: "", why: "a new helper" },
  ],
  exemplar: { ref: "packages/server/src/members.ts", copy: "same route shape and test layout" },
  commands: ["vp test packages/server/src/invitations.test.ts"],
  constraints: ["Every query on tenant data is scoped by tenant id"],
  in_scope: ["the route and its tests"],
  split_off: ["Console button for revoking an invitation"],
  decisions: [{ question: "Hard delete or soft delete?", answer: "Soft delete: revoked_at, as members do.", basis: "packages/server/src/members.ts" }],
  needs_decision: "",
};

function checkout() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-brief-"));
  fs.mkdirSync(path.join(dir, "packages/server/src"), { recursive: true });
  for (const f of ["invitations.ts", "invitations.test.ts", "members.ts"]) fs.writeFileSync(path.join(dir, "packages/server/src", f), "export {};\n");
  return dir;
}

test("a task brief is bounded, checked against the checkout and rendered as the definition of done", () => {
  const dir = checkout();
  try {
    const brief = groundBrief(normalizeBrief(RAW), dir);
    assert.equal(brief.tests.length, 1, "a test without a file is dropped");
    assert.deepEqual(brief.files.map((f) => f.exists), [true, false]);
    const md = formatBrief(brief);
    assert.ok(md.startsWith(BRIEF_MARKER));
    assert.match(md, /### Definition of done\n- \[ \] DELETE \/invitations/);
    assert.match(md, /`packages\/server\/src\/made-up\.ts` \(new file\)/, "a path that does not exist is marked as new");
    assert.match(md, /### Follow this example\n- `packages\/server\/src\/members\.ts`/);
    assert.match(md, /Leave out \(list it in `split_off`\): Console button/);
    assert.match(md, /Reviewer: judge the change against these criteria/);
    assert.ok(md.length <= 7000);

    // An exemplar the model made up is dropped; paths outside the checkout never count as existing.
    assert.equal(groundBrief(normalizeBrief({ ...RAW, exemplar: { ref: "packages/nope.ts", copy: "x" } }), dir).exemplar, null);
    assert.equal(groundBrief(normalizeBrief({ ...RAW, files: [{ path: "../../etc/passwd" }] }), dir).files[0].exists, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("output with no criteria and no files is not a brief; oversized output is cut down", () => {
  assert.equal(normalizeBrief(null), null);
  assert.equal(normalizeBrief({ status: "completed", summary: "implemented it", files_changed: ["a.ts"] }), null, "an implementer-style answer is not a brief");
  const big = normalizeBrief({ acceptance_criteria: Array.from({ length: 30 }, (_, i) => `criterion ${i} ${"x".repeat(900)}`), files: Array.from({ length: 40 }, (_, i) => ({ path: `p/${i}.ts` })) });
  assert.equal(big.acceptanceCriteria.length, 8);
  assert.equal(big.files.length, 12);
  assert.ok(big.acceptanceCriteria[0].length <= 300);
});

test("the brief travels with the issue once, and makes an issue without criteria ready", () => {
  const issue = { number: 7, title: "Revoke invitations", body: "Admins should be able to revoke an invitation that was sent by mistake." };
  assert.equal(checkIssueReadiness(issue).ready, false);
  const item = { taskBrief: { markdown: formatBrief(normalizeBrief(RAW)) } };
  const briefed = withTaskBrief(issue, item);
  assert.ok(briefed.body.includes(BRIEF_MARKER));
  assert.equal(checkIssueReadiness(briefed).ready, true, "the definition of done counts as acceptance criteria");
  assert.equal(withTaskBrief(briefed, item).body, briefed.body, "never added twice");
  assert.equal(withTaskBrief(issue, {}).body, issue.body, "no brief stored: the issue is unchanged");
});

test("the research run is read-only on the base checkout; a failed or unusable run builds no brief", async () => {
  const dir = checkout();
  try {
    const calls = [];
    const args = { config: { runtime: {} }, repoConfig: { owner: "o", name: "r", defaultBranch: "main" }, issue: { number: 7, title: "Revoke invitations", labels: ["enhancement"], body: "Body" }, basePath: dir, extractJson: (text) => JSON.parse(text) };
    const ok = await buildTaskBrief({ ...args, invoke: async (p) => (calls.push(p), { ok: true, stdout: JSON.stringify(RAW), driver: "claude", model: "opus" }) });
    assert.equal(calls[0].readOnly, true);
    assert.equal(calls[0].allowGithubCli, false);
    assert.equal(calls[0].worktreePath, dir);
    assert.match(calls[0].prompt, /Issue #7: Revoke invitations/);
    assert.equal(ok.brief.acceptanceCriteria.length, 2);
    assert.equal(ok.driver, "claude");
    assert.ok(ok.markdown.includes("### Definition of done"));

    const failed = await buildTaskBrief({ ...args, invoke: async () => ({ ok: false, stderr: "rate limit" }) });
    assert.equal(failed.brief, null);
    assert.match(failed.error, /rate limit/);
    const junk = await buildTaskBrief({ ...args, invoke: async () => ({ ok: true, stdout: "{}" }) });
    assert.equal(junk.brief, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("FACTORY_TASK_BRIEF=false turns the brief off", () => {
  assert.equal(taskBriefEnabled({}), true);
  assert.equal(taskBriefEnabled({ FACTORY_TASK_BRIEF: "false" }), false);
});
