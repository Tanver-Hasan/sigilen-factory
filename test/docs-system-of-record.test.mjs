import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildProjectMap } from "../src/project-knowledge.mjs";

test("project map starts research from the repo's system of record: ARCHITECTURE.md, docs indexes, active plans", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-sor-"));
  try {
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "# Rules\nMap only.\n");
    fs.writeFileSync(path.join(dir, "ARCHITECTURE.md"), "# Architecture\nTenant Workers behind a dispatcher.\n");
    fs.mkdirSync(path.join(dir, "docs/design-docs"), { recursive: true });
    fs.mkdirSync(path.join(dir, "docs/product-specs"), { recursive: true });
    fs.mkdirSync(path.join(dir, "docs/exec-plans/active"), { recursive: true });
    fs.writeFileSync(path.join(dir, "docs/design-docs/index.md"), "# Design docs\n- tenant-signer.md\n");
    fs.writeFileSync(path.join(dir, "docs/product-specs/index.md"), "# Product specs\n- organizations.md\n");
    fs.writeFileSync(path.join(dir, "docs/exec-plans/active/epic-1090.md"), "# Epic 1090\n");
    const map = buildProjectMap({ checkoutPath: dir, repoConfig: { name: "demo" } });
    assert.match(map, /## Architecture \(`ARCHITECTURE\.md`, start\)\n# Architecture\nTenant Workers/);
    assert.match(map, /## `docs\/design-docs\/index\.md` \(start\)\n# Design docs/);
    assert.match(map, /## `docs\/product-specs\/index\.md` \(start\)/);
    assert.match(map, /## Active execution plans \(`docs\/exec-plans\/active\/`, 1\)\n`epic-1090\.md`/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const orch = fs.readFileSync(new URL("../src/orchestrator.mjs", import.meta.url), "utf8");
  assert.match(orch, /keep \\`\$\{repoConfig\.execPlansDir\}\/active\/epic-\$\{epic\.number\}\.md\\` current/);
  const cfg = JSON.parse(fs.readFileSync(new URL("../config/repos.json", import.meta.url), "utf8")).repos.VerifyX;
  assert.equal(cfg.execPlansDir, "docs/exec-plans");
  assert.ok(cfg.researchOwnedPaths.paths.includes("docs/design-docs/**") && cfg.researchOwnedPaths.paths.includes("architecture/**"), "old and new layouts both covered");
});
