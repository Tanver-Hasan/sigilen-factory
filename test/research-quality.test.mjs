import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { taskBriefInsight } from "../src/evals.mjs";
import { listPapercuts } from "../src/papercuts.mjs";
import { findStaleDocReferences, getProjectKnowledge } from "../src/project-knowledge.mjs";
import { remediationFor, remediationSection } from "../src/remediation.mjs";
import { briefPaths, formatBrief, groundBrief, normalizeBrief, scoreBrief } from "../src/task-brief.mjs";
import { checkEvidencePaths, decideUnblock, normalizeDiagnosis } from "../src/unblock-research.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe" }).toString().trim();
const write = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

test("a failed check tells the fixer how that kind of failure is fixed, the repository's own hint first", () => {
  const repoConfig = {
    gateACommands: [{ name: "format-check", cmd: "vp fmt --check", fixHint: "Run `vp fmt <files>` on the files you changed." }],
    remediation: { "threat-model": "Run `node scripts/threat-model.mjs render` after editing threats.json." },
  };
  const fmt = remediationFor(repoConfig, { name: "format-check" });
  assert.ok(fmt.startsWith("Run `vp fmt <files>`"), "the repository's hint comes first");
  assert.match(fmt, /formatting only/i, "then the built-in hint for that kind of check");
  assert.match(remediationFor(repoConfig, { name: "threat-model-check" }), /threat-model\.mjs render[\s\S]*do not edit generated files by hand/);
  assert.match(remediationFor({}, { name: "affected-typecheck" }), /@ts-ignore/);
  assert.match(remediationFor({}, { name: "affected-test" }), /never delete or skip a test/);
  assert.match(remediationFor({}, { name: "lint" }), /Never disable a rule/);
  assert.equal(remediationFor({}, { name: "something-unknown" }), "");
  assert.equal(remediationFor({ remediation: { "(": "bad pattern" } }, { name: "lint" }).includes("bad pattern"), false, "a bad pattern never breaks the fixer");
  assert.match(remediationSection({}, { name: "lint" }), /^## How this kind of failure is fixed here\n/);
  assert.equal(remediationSection({}, null), "");
});

test("research claims are checked by plain code: a symbol that is not in the named file is flagged", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-claims-"));
  try {
    write(dir, "packages/server/src/invitations.ts", "export function revokeInvitation() {}\n");
    const brief = groundBrief(
      normalizeBrief({
        acceptance_criteria: ["works"],
        files: [
          { path: "packages/server/src/invitations.ts", symbol: "revokeInvitation()", why: "add the check" },
          { path: "packages/server/src/invitations.ts", symbol: "InvitationService.expireAll", why: "does not exist" },
          { path: "packages/server/src/new.ts", symbol: "createThing", why: "new" },
        ],
      }),
      dir
    );
    assert.deepEqual(brief.files.map((f) => f.symbolFound), [true, false, undefined], "only symbols in existing files are checked");
    assert.deepEqual(brief.verified, { filesNamed: 3, filesExisting: 2, symbolsChecked: 2, symbolsFound: 1 });
    const md = formatBrief(brief);
    assert.match(md, /`InvitationService\.expireAll` \(not found in this file: locate it before you build on it\)/);
    assert.doesNotMatch(md, /`revokeInvitation\(\)` \(not found/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a brief is graded against the change that was built: did it name the right files?", () => {
  const brief = normalizeBrief({ acceptance_criteria: ["x"], files: [{ path: "./packages/a/src/x.ts" }, { path: "packages/a/src/y.ts" }], tests: [{ file: "packages/a/src/x.test.ts", case: "c" }] });
  assert.deepEqual(briefPaths(brief), ["packages/a/src/x.ts", "packages/a/src/y.ts", "packages/a/src/x.test.ts"]);
  const score = scoreBrief(briefPaths(brief), ["packages/a/src/x.ts", "packages/a/src/x.test.ts", "packages/a/src/z.ts", "packages/b/src/w.ts", "pnpm-lock.yaml"]);
  assert.deepEqual(score, { named: 3, changed: 4, hit: 2, precision: 0.67, recall: 0.5 }, "the lock file is not counted");
  assert.equal(scoreBrief([], ["a.ts"]), null);
  assert.equal(scoreBrief(["a.ts"], []), null);

  const attempts = [
    { outcome: "merged", taskBrief: true, briefScore: { precision: 1, recall: 0.5 } },
    { outcome: "blocked", taskBrief: true, briefScore: { precision: 0.5, recall: 0.5 } },
    { outcome: "blocked" },
    { outcome: "in_progress", taskBrief: true },
  ];
  const insight = taskBriefInsight(attempts, attempts.filter((a) => a.outcome !== "in_progress"));
  assert.equal(insight.withBrief.n, 2);
  assert.equal(insight.withBrief.rate, 50);
  assert.equal(insight.withoutBrief.n, 1);
  assert.equal(insight.scored, 2);
  assert.equal(insight.avgPrecision, 0.75);
  assert.equal(insight.avgRecall, 0.5);
});

test("a diagnosis whose cited files do not exist is not acted on", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-evidence-"));
  try {
    write(dir, "packages/server/src/a.ts", "x\n");
    const real = ["packages/server/src/a.ts: the guard is missing", "the CI log shows a timeout"];
    assert.deepEqual(checkEvidencePaths(real, dir), { cited: 1, found: 1 });
    const invented = ["packages/server/src/nope.ts: wrong default", "`packages/ui/src/gone.tsx`: unused", "packages/x/y.ts:12 the loop"];
    assert.deepEqual(checkEvidencePaths(invented, dir), { cited: 3, found: 0 });
    assert.deepEqual(checkEvidencePaths(invented, dir, ["packages/ui/src/gone.tsx"]), { cited: 3, found: 1 }, "a file the change itself adds counts");
    const diag = normalizeDiagnosis({ action: "retry_with_plan", confidence: "high", plan: ["1. do it"], root_cause: "x" });
    assert.equal(decideUnblock(diag, { reason: "Gate A failed" }, { evidence: { cited: 3, found: 0 } }).action, "needs_owner");
    assert.equal(decideUnblock(diag, { reason: "Gate A failed" }, { evidence: { cited: 3, found: 1 } }).action, "retry_with_plan");
    assert.equal(decideUnblock(diag, { reason: "Gate A failed" }, { evidence: { cited: 1, found: 0 } }).action, "retry_with_plan", "one wrong path alone does not veto");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("doc gardening without a model: guides that point at files that no longer exist are reported as papercuts", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vf-docs-"));
  try {
    git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
    const base = path.join(root, "demo");
    git(root, "clone", "-q", path.join(root, "origin.git"), base);
    write(base, ".gitignore", "packages/server/.dev.vars\n");
    write(base, "scripts/check.mjs", "");
    write(base, "packages/server/src/routes.ts", "");
    write(base, "packages/server/scripts/emit.ts", "");
    write(base, "AGENTS.md", "Run `scripts/check.mjs`. Routes live in `packages/server/src/routes.ts`.\nSee `scripts/removed-long-ago.mjs` and `packages/*/src/index.ts`, `packages/<pkg>/AGENTS.md`, `dist/out.js`, `vp test path/to/file.ts`.\n");
    write(base, "packages/server/AGENTS.md", "Use `scripts/emit.ts` (relative to this package) and `src/routes.ts`. Secrets in `packages/server/.dev.vars`. Old: `src/handlers/legacy.ts`.\n");
    git(base, "add", "-A");
    git(base, "commit", "-q", "-m", "init");
    git(base, "push", "-q", "origin", "HEAD:main");
    git(base, "fetch", "-q", "origin");

    assert.deepEqual(findStaleDocReferences(base), [
      { doc: "AGENTS.md", ref: "scripts/removed-long-ago.mjs" },
      { doc: "packages/server/AGENTS.md", ref: "src/handlers/legacy.ts" },
    ], "patterns, placeholders, build output, ignored files and package-relative paths are not reported");

    const config = { runtime: { stateFile: path.join(root, "state", "state.json") } };
    await getProjectKnowledge({ config, repoConfig: { owner: "o", name: "demo", defaultBranch: "main" }, basePath: base });
    const cuts = listPapercuts(config.runtime.stateFile);
    assert.equal(cuts.length, 2);
    assert.ok(cuts.every((c) => c.kind === "wrong_instruction"));
    assert.match(cuts.map((c) => c.detail).join("\n"), /AGENTS\.md points agents at scripts\/removed-long-ago\.mjs, which does not exist/);
    // Served from the cache while the branch has not moved: the same reference is not reported again.
    await getProjectKnowledge({ config, repoConfig: { owner: "o", name: "demo", defaultBranch: "main" }, basePath: base });
    assert.deepEqual(listPapercuts(config.runtime.stateFile).map((c) => c.count), [1, 1]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
