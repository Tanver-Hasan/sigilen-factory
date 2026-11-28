import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildProjectMap, buildResearchRuntimeConfig, getProjectKnowledge, knowledgePrefix, researchBudgetStatus, takeResearchBudget } from "../src/project-knowledge.mjs";
import { buildTaskBrief } from "../src/task-brief.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe" }).toString().trim();
const repoConfig = { owner: "o", name: "demo", defaultBranch: "main" };

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vf-know-"));
  git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
  const base = path.join(root, "demo");
  git(root, "clone", "-q", path.join(root, "origin.git"), base);
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
    fs.writeFileSync(path.join(base, rel), text);
  };
  write("AGENTS.md", "# Rules\n\nEvery query on tenant data is scoped by tenant id.\n");
  write("package.json", JSON.stringify({ name: "demo", scripts: { test: "vp test", lint: "vp lint" } }));
  write("packages/server/package.json", JSON.stringify({ name: "@demo/server", description: "The authorization server", scripts: { test: "vp test", typecheck: "tsc --noEmit", postinstall: "x" } }));
  write("packages/server/AGENTS.md", "# Server\n\nRoutes live in src/routes.\n");
  write("packages/ui/README.md", "# UI\n\nShared console components.\n");
  write("packages/ui/package.json", JSON.stringify({ name: "@demo/ui" }));
  write("scripts/check-migration-numbers.mjs", "");
  write("migrations/0001_init.sql", "");
  write("migrations/0002_orgs.sql", "");
  write("architecture/threat-model.md", "# Threat model\n");
  write(".factory/project-knowledge.md", "Tenants are isolated per D1 database.\n");
  git(base, "add", "-A");
  git(base, "commit", "-q", "-m", "init");
  git(base, "push", "-q", "origin", "HEAD:main");
  git(base, "fetch", "-q", "origin");
  return { root, base, write };
}

test("the project map is built from the repository with plain code and is the same text for the same structure", () => {
  const r = makeRepo();
  try {
    const map = buildProjectMap({ checkoutPath: r.base, repoConfig });
    assert.match(map, /^# Project map: o\/demo/);
    assert.match(map, /Tenants are isolated per D1 database/, "facts the repository curates come first");
    assert.match(map, /Every query on tenant data is scoped by tenant id/);
    assert.match(map, /- `packages\/server`: The authorization server · scripts: test, typecheck · has AGENTS\.md/);
    assert.match(map, /- `packages\/ui`: Shared console components\./, "a package without a description uses its README");
    assert.match(map, /2 files in `migrations\/`; the latest is `0002_orgs\.sql`/);
    assert.match(map, /`check-migration-numbers\.mjs`/);
    assert.match(map, /`threat-model\.md`/);
    assert.equal(buildProjectMap({ checkoutPath: r.base, repoConfig }), map, "no dates or commit ids: stable for prompt caches");
    assert.ok(map.length <= 16_000);
    assert.equal(knowledgePrefix(""), "");
    assert.ok(knowledgePrefix(map).startsWith(map));
  } finally {
    fs.rmSync(r.root, { recursive: true, force: true });
  }
});

test("the map is cached per commit of the default branch and rebuilt only when it moves", async () => {
  const r = makeRepo();
  try {
    const config = { runtime: { stateFile: path.join(r.root, "state", "state.json") } };
    const first = await getProjectKnowledge({ config, repoConfig, basePath: r.base });
    const cache = path.join(r.root, "state", "project-knowledge", "o-demo.json");
    const stored = JSON.parse(fs.readFileSync(cache, "utf8"));
    assert.equal(stored.markdown, first);
    assert.equal(stored.sha, git(r.base, "rev-parse", "origin/main"));

    // The working tree changes but the default branch has not moved: the cached map is served (no rebuild).
    r.write("packages/new/package.json", JSON.stringify({ name: "@demo/new", description: "A new package" }));
    assert.equal(await getProjectKnowledge({ config, repoConfig, basePath: r.base }), first);

    // The default branch moves: rebuilt once, and the cache follows.
    git(r.base, "add", "-A");
    git(r.base, "commit", "-q", "-m", "new package");
    git(r.base, "push", "-q", "origin", "HEAD:main");
    git(r.base, "fetch", "-q", "origin");
    const second = await getProjectKnowledge({ config, repoConfig, basePath: r.base });
    assert.match(second, /`packages\/new`: A new package/);
    assert.equal(JSON.parse(fs.readFileSync(cache, "utf8")).markdown, second);
    assert.equal(await getProjectKnowledge({ config, repoConfig, basePath: path.join(r.root, "missing") }), "", "no checkout: research runs without the map");
  } finally {
    fs.rmSync(r.root, { recursive: true, force: true });
  }
});

test("research runs use the most capable model and never fall back to a weaker default", () => {
  const config = { runtime: { models: { claude: { high: "opus", standard: "opus", fast: "sonnet" }, cursor: { high: "grok-4.7-high" }, devin: { high: "default" } }, verifierDriver: "antigravity", verifierFailover: "claude,cursor,devin" } };
  const dflt = buildResearchRuntimeConfig(config, {}).runtime;
  assert.equal(dflt.verifierDriver, "claude");
  assert.equal(dflt.models.claude.high, "claude-fable-5-2", "Fable 5.2 even when no model is configured");
  assert.equal(dflt.models.claude.standard, "opus", "other tiers are untouched");
  assert.equal(dflt.verifierFailover, "cursor", "only the listed strong fallback; never devin's default model");
  assert.equal(dflt.models.cursor.high, "grok-4.7-xhigh");
  assert.equal(config.runtime.models.claude.high, "opus", "the factory's own config is not changed");

  const custom = buildResearchRuntimeConfig(config, { FACTORY_RESEARCH_MODEL: "claude-mythos-5-2", FACTORY_PLANNER_MODEL: "claude-fable-5-2", FACTORY_RESEARCH_FAILOVER: "" }).runtime;
  assert.equal(custom.models.claude.high, "claude-mythos-5-2");
  assert.equal(custom.verifierFailover, "", "no fallback at all when none is listed");
  assert.equal(buildResearchRuntimeConfig(config, { FACTORY_PLANNER_MODEL: "claude-fable-5-2" }).runtime.models.claude.high, "claude-fable-5-2");
});

test("research runs are counted against a daily budget", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-budget-"));
  try {
    const stateFile = path.join(dir, "state.json");
    const day1 = new Date("2026-11-28T10:00:00Z");
    assert.equal(takeResearchBudget(stateFile, "task_brief", { now: day1, limit: 2 }), true);
    assert.equal(takeResearchBudget(stateFile, "unblock", { now: day1, limit: 2 }), true);
    assert.equal(takeResearchBudget(stateFile, "task_brief", { now: day1, limit: 2 }), false, "the budget is used up");
    assert.deepEqual(researchBudgetStatus(stateFile, { now: day1, limit: 2 }), { day: "2026-11-28", total: 2, byKind: { task_brief: 1, unblock: 1 }, limit: 2 });
    assert.equal(takeResearchBudget(stateFile, "task_brief", { now: new Date("2026-11-29T00:01:00Z"), limit: 2 }), true, "a new day starts a new budget");
    assert.equal(takeResearchBudget(stateFile, "x", { now: day1, limit: 0 }), true, "0 means no limit");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the project map is the first thing in a research prompt, before anything that changes per issue", async () => {
  const r = makeRepo();
  try {
    const map = buildProjectMap({ checkoutPath: r.base, repoConfig });
    let prompt = "";
    await buildTaskBrief({
      config: { runtime: {} },
      repoConfig,
      issue: { number: 7, title: "Revoke invitations", labels: [], body: "Body" },
      basePath: r.base,
      projectKnowledge: map,
      extractJson: () => null,
      invoke: async (p) => ((prompt = p.prompt), { ok: true, stdout: "" }),
    });
    assert.ok(prompt.startsWith(map), "stable text first");
    assert.ok(prompt.indexOf("Issue #7") > map.length, "the issue comes after it");
  } finally {
    fs.rmSync(r.root, { recursive: true, force: true });
  }
});
