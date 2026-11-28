import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appCheckApplies, appCheckSection, runAppCheck } from "../src/app-check.mjs";
import { buildProjectMap, getProjectKnowledge, readCuratedKnowledge, refreshCuratedKnowledge, verifyFacts } from "../src/project-knowledge.mjs";
import { buildTaskBrief, gatherAreaFindings, researchAreas } from "../src/task-brief.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe" }).toString().trim();
const write = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const repoConfig = { owner: "o", name: "demo", defaultBranch: "main" };

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vf-extras-"));
  git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
  const base = path.join(root, "demo");
  git(root, "clone", "-q", path.join(root, "origin.git"), base);
  write(base, "AGENTS.md", "# Rules\n");
  write(base, "packages/server/src/db/tenant.ts", "export const tenantDb = 1;\n");
  write(base, "packages/server/src/routes.ts", "export const routes = [];\n");
  write(base, "packages/ui/src/app.tsx", "export const App = 1;\n");
  write(base, "packages/billing/src/index.ts", "export const bill = 1;\n");
  git(base, "add", "-A");
  git(base, "commit", "-q", "-m", "init");
  git(base, "push", "-q", "origin", "HEAD:main");
  git(base, "fetch", "-q", "origin");
  return { root, base, config: { runtime: { stateFile: path.join(root, "state", "state.json") } } };
}

test("the research agent writes the cross-cutting facts once; only facts whose file exists are kept, and they join the map", async () => {
  const r = makeRepo();
  try {
    const facts = {
      facts: [
        { fact: "Tenant data lives in one database per tenant.", source: "packages/server/src/db/tenant.ts" },
        { fact: "Routes are registered in one table.", source: "./packages/server/src/routes.ts:12" },
        { fact: "The console is a single-page app.", source: "packages/ui/src/app.tsx" },
        { fact: "Invented: billing runs nightly.", source: "packages/billing/src/cron.ts" },
        { fact: "No source at all." },
      ],
    };
    assert.deepEqual(verifyFacts(facts, r.base).kept.map((f) => f.source), ["packages/server/src/db/tenant.ts", "packages/server/src/routes.ts", "packages/ui/src/app.tsx"]);
    assert.equal(verifyFacts(facts, r.base).dropped.length, 1);

    let calls = 0;
    const args = { config: r.config, repoConfig, basePath: r.base, extractJson: (t) => JSON.parse(t), invoke: async (p) => (calls++, assert.equal(p.readOnly, true), assert.ok(p.prompt.startsWith("# Project map: o/demo")), { ok: true, stdout: JSON.stringify(facts), driver: "claude", model: "claude-fable-5-2" }) };
    const now = Date.parse("2026-11-28T10:00:00Z");
    assert.deepEqual(await refreshCuratedKnowledge({ ...args, now }), { refreshed: true, facts: 3, dropped: 1 });
    const stored = readCuratedKnowledge(r.config.runtime.stateFile, repoConfig);
    assert.match(stored.markdown, /- Tenant data lives in one database per tenant\. \(`packages\/server\/src\/db\/tenant\.ts`\)/);
    assert.doesNotMatch(stored.markdown, /Invented/);

    // The facts are part of the cached map from now on, under their own heading.
    const map = await getProjectKnowledge({ config: r.config, repoConfig, basePath: r.base });
    assert.match(map, /## How the system fits together \(written by the research agent, each fact checked against its file\)\n- Tenant data lives/);

    // Not repeated while fresh; repeated after the refresh period; never when the budget is used up.
    assert.equal((await refreshCuratedKnowledge({ ...args, now: now + 3 * 86_400_000 })).reason, "fresh");
    assert.equal(calls, 1);
    assert.equal((await refreshCuratedKnowledge({ ...args, now: now + 15 * 86_400_000, takeBudget: () => false })).reason, "budget");
    assert.equal((await refreshCuratedKnowledge({ ...args, now: now + 15 * 86_400_000 })).refreshed, true);
    assert.equal(calls, 2);

    // A repository that keeps its own file is left alone, and its file wins in the map.
    write(r.base, ".factory/project-knowledge.md", "Curated by the owner.\n");
    assert.equal((await refreshCuratedKnowledge({ ...args, now: now + 60 * 86_400_000 })).reason, "the repository keeps its own");
    const own = buildProjectMap({ checkoutPath: r.base, repoConfig, curatedFallback: stored.markdown });
    assert.match(own, /Curated by the owner/);
    assert.doesNotMatch(own, /How the system fits together/);
  } finally {
    fs.rmSync(r.root, { recursive: true, force: true });
  }
});

test("a research run that yields too few checkable facts stores nothing and is not retried for a day", async () => {
  const r = makeRepo();
  try {
    let calls = 0;
    const args = { config: r.config, repoConfig, basePath: r.base, extractJson: (t) => JSON.parse(t), invoke: async () => (calls++, { ok: true, stdout: JSON.stringify({ facts: [{ fact: "x", source: "nope.ts" }] }) }) };
    const now = Date.parse("2026-11-28T10:00:00Z");
    assert.equal((await refreshCuratedKnowledge({ ...args, now })).reason, "no usable facts");
    assert.equal(readCuratedKnowledge(r.config.runtime.stateFile, repoConfig), null);
    assert.equal((await refreshCuratedKnowledge({ ...args, now: now + 3_600_000 })).reason, "fresh");
    assert.equal(calls, 1);
    assert.equal((await refreshCuratedKnowledge({ ...args, now: now + 2 * 86_400_000 })).reason, "no usable facts");
    assert.equal(calls, 2);
  } finally {
    fs.rmSync(r.root, { recursive: true, force: true });
  }
});

test("app check: opt-in per repo, only for the paths it is for, and Gate B is told what was observed", async () => {
  const config = { runtime: {} };
  const repo = { appCheck: { command: "node scripts/factory-app-check.mjs", timeoutMin: 3, paths: ["packages/server/"] } };
  assert.equal(appCheckApplies({}, ["a.ts"]), false);
  assert.equal(appCheckApplies(repo, ["packages/ui/src/app.tsx"]), false);
  assert.equal(appCheckApplies(repo, ["packages/server/src/routes.ts"]), true);
  assert.equal(appCheckApplies({ appCheck: { command: "x" } }, ["anything.ts"]), true, "no paths listed: every change");
  assert.deepEqual(await runAppCheck({ config, repoConfig: {}, worktreePath: "/w", baseRepoPath: "/b", changedFiles: ["a.ts"] }), { ran: false });

  const seen = [];
  const pass = await runAppCheck({ config, repoConfig: repo, worktreePath: "/w", baseRepoPath: "/b", changedFiles: ["packages/server/src/routes.ts"], issueNumber: 7, sandboxRunner: async (p) => (seen.push(p), { code: 0, stdout: "GET /healthz -> 200\nPOST /token -> 200\n", stderr: "" }) });
  assert.equal(pass.ok, true);
  assert.equal(seen[0].shellCmd, repo.appCheck.command);
  assert.equal(seen[0].timeoutMs, 180_000);
  assert.deepEqual(seen[0].extraEnv, { FACTORY_CHANGED_FILES: "packages/server/src/routes.ts", FACTORY_ISSUE: "7" });
  assert.match(appCheckSection(pass), /the check passed[\s\S]*GET \/healthz -> 200/);

  const fail = await runAppCheck({ config, repoConfig: repo, worktreePath: "/w", baseRepoPath: "/b", changedFiles: ["packages/server/src/routes.ts"], sandboxRunner: async () => ({ code: 1, stdout: "", stderr: "Error: listen EADDRINUSE\n" }) });
  assert.equal(fail.ok, false);
  assert.match(appCheckSection(fail), /the check FAILED \(exit 1\)\. Treat this as a blocker[\s\S]*EADDRINUSE/);
  assert.equal(appCheckSection({ ran: false }), "");
});

test("parallel research: one sub-agent per area with a boundary and a fixed output, and the lead writes from their findings", async () => {
  const r = makeRepo();
  try {
    const issue = { number: 9, title: "Org billing", labels: [], body: "Touches packages/server and packages/ui, and packages/billing; not packages/missing." };
    assert.deepEqual(researchAreas(issue, r.base), ["packages/billing", "packages/server", "packages/ui"]);
    assert.deepEqual(researchAreas({ body: "only packages/server" }, r.base), ["packages/server"]);

    const prompts = [];
    let running = 0;
    let peak = 0;
    const invoke = async (p) => {
      prompts.push(p.prompt);
      const area = (p.prompt.match(/report what in `([^`]+)` matters/) || [])[1];
      if (!area) return { ok: true, stdout: JSON.stringify({ acceptance_criteria: ["works"], files: [{ path: "packages/server/src/routes.ts" }] }), driver: "claude" };
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((res) => setTimeout(res, 20));
      running -= 1;
      return { ok: true, stdout: JSON.stringify({ files: [{ path: `${area}/src/x.ts`, symbol: "x", why: "the entry point" }], tests: [`${area}/src/x.test.ts`], constraints: ["scope by tenant"], notes: "small" }) };
    };
    const common = { config: { runtime: {} }, repoConfig, issue, basePath: r.base, invoke, extractJson: (t) => JSON.parse(t), projectKnowledge: "# Project map: o/demo" };

    // Off by default: one research run, no sub-agents.
    await buildTaskBrief(common);
    assert.equal(prompts.length, 1);

    prompts.length = 0;
    let budget = 2;
    const res = await buildTaskBrief({ ...common, fanout: { max: 3, takeBudget: () => budget-- > 0 } });
    assert.equal(res.brief.acceptanceCriteria.length, 1);
    assert.equal(prompts.length, 3, "two sub-agents (the budget allowed two of the three areas) and the lead");
    assert.ok(peak >= 2, "the sub-agents ran at the same time");
    assert.ok(prompts.slice(0, 2).every((p) => p.startsWith("# Project map: o/demo") && /Boundary: read only `packages\//.test(p)));
    const lead = prompts[2];
    assert.match(lead, /## Findings from research sub-agents/);
    assert.match(lead, /### packages\/billing\n- `packages\/billing\/src\/x\.ts` · `x`: the entry point\n- Test: `packages\/billing\/src\/x\.test\.ts`\n- Constraint: scope by tenant/);

    // One area is not a fan-out.
    assert.deepEqual(await gatherAreaFindings({ ...common, issue: { number: 1, body: "only packages/server" }, fanout: { max: 3 } }), []);
  } finally {
    fs.rmSync(r.root, { recursive: true, force: true });
  }
});
