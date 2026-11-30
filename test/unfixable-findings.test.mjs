import assert from "node:assert/strict";
import test from "node:test";
import { dropUnfixableFindings, keepPlanOffProtectedFiles } from "../src/finding-check.mjs";
import { protectedForIssue } from "../src/gates.mjs";

const REPO = { researchOwnedPaths: { paths: ["architecture/**"], allow: ["architecture/threat-model/**"] } };

test("which files an issue may not change depends on its labels", () => {
  const plain = protectedForIssue(REPO, ["priority:P1", "security"]);
  assert.equal(plain("architecture/vault-tenant-secrets.md"), true, "a research-owned design document");
  assert.equal(plain("./architecture/vault-tenant-secrets.md"), true);
  assert.equal(plain("architecture/threat-model/threats.json"), false, "the threat model is on the allow-list");
  assert.equal(plain("packages/server/AGENTS.md"), true, "an agent guide");
  assert.equal(plain("packages/server/src/a.ts"), false);
  assert.equal(plain(""), false);
  assert.equal(protectedForIssue(REPO, ["research-approved"])("architecture/vault-tenant-secrets.md"), false);
  assert.equal(protectedForIssue(REPO, ["tooling"])("packages/server/AGENTS.md"), false);
  assert.equal(protectedForIssue(REPO, ["tooling"])("architecture/x.md"), true, "the tooling label does not open design documents");
});

test("a review that fails only for files the issue may not change passes, and the findings become follow-ups", () => {
  const isProtected = protectedForIssue(REPO, ["security"]);
  const verdict = {
    verdict: "FAIL",
    summary: "The code is correct. The design document is stale.",
    defects: [
      { severity: "major", file: "architecture/vault-tenant-secrets.md", line: 51, issue: "Still describes the shared-widget fallback." },
      { severity: "major", issue: "packages/control-plane/AGENTS.md and packages/server/AGENTS.md still describe the old behaviour." },
      { severity: "minor", file: "packages/server/src/turnstile.ts", line: 12, issue: "A comment is out of date." },
    ],
  };
  const out = dropUnfixableFindings({ verdict, isProtected });
  assert.equal(out.flippedToPass, true);
  assert.equal(out.verdict.verdict, "PASS");
  assert.deepEqual(out.verdict.defects.map((d) => d.file), ["packages/server/src/turnstile.ts"], "a minor finding on code stays, and does not block");
  assert.deepEqual(out.followUps.map((f) => f.file), ["architecture/vault-tenant-secrets.md", "packages/control-plane/AGENTS.md"]);
  assert.match(out.verdict.summary, /2 finding\(s\) concern files this issue may not change/);
});

test("a real defect still fails the change, whatever else is dropped", () => {
  const isProtected = protectedForIssue(REPO, []);
  const verdict = {
    verdict: "FAIL",
    defects: [
      { severity: "major", file: "architecture/design.md", issue: "Stale." },
      { severity: "blocker", file: "packages/server/src/delete.ts", line: 40, issue: "The delete is not scoped by tenant id." },
      // Names a protected file and a code file: the code file can be fixed, so this stays.
      { severity: "major", issue: "packages/server/src/routes.ts does not implement what architecture/design.md specifies for resend." },
    ],
  };
  const out = dropUnfixableFindings({ verdict, isProtected });
  assert.equal(out.flippedToPass, false);
  assert.equal(out.verdict.verdict, "FAIL");
  assert.deepEqual(out.verdict.defects.map((d) => d.severity), ["blocker", "major"]);
  assert.equal(out.followUps.length, 1);
  // Nothing protected is cited: the verdict is returned untouched.
  const clean = { verdict: "FAIL", defects: [{ severity: "major", file: "src/a.ts", issue: "bug" }] };
  assert.equal(dropUnfixableFindings({ verdict: clean, isProtected }).verdict, clean);
});

test("a research plan is kept off files the issue may not change", () => {
  const isProtected = protectedForIssue(REPO, []);
  const guarded = keepPlanOffProtectedFiles(
    ["Work on the existing branch.", "Edit only architecture/vault-tenant-secrets.md: line 51 must describe the shared widget.", "Re-run the control-plane tests."],
    isProtected
  );
  assert.deepEqual(guarded.removed, ["architecture/vault-tenant-secrets.md"]);
  assert.match(guarded.plan[0], /^Do not edit architecture\/vault-tenant-secrets\.md: this issue may not change that file/);
  assert.deepEqual(guarded.plan.slice(1), ["Work on the existing branch.", "Re-run the control-plane tests."]);

  // A plan that was only about the protected file becomes "change nothing, review again".
  const only = keepPlanOffProtectedFiles(["Rewrite packages/server/AGENTS.md line 81."], isProtected);
  assert.equal(only.plan.length, 2);
  assert.match(only.plan[1], /^Change nothing else/);
  const untouched = ["Fix resend in packages/server/src/routes/invitations.ts."];
  assert.deepEqual(keepPlanOffProtectedFiles(untouched, isProtected), { plan: untouched, removed: [] });
});
