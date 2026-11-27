import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { semgrepCheck } from "../src/gates.mjs";

/** A temp repo whose origin/main is the initial commit, so new files count as changed. */
function repoWith(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-sg-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

/** A stand-in semgrep that records its arguments and reports one finding per scanned file. */
function fakeSemgrep(dir) {
  const bin = path.join(dir, ".bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, "semgrep"),
    `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(path.join(dir, ".args.json"))}, JSON.stringify(args));
const cfg = fs.readFileSync(args[args.indexOf("--config") + 1], "utf8");
fs.writeFileSync(${JSON.stringify(path.join(dir, ".rules.yml"))}, cfg);
const files = args.filter((a) => /\\.(ts|go)$/.test(a));
console.log(JSON.stringify({ results: files.map((f) => ({ path: f, start: { line: 1 }, check_id: "x.vf-no-eval", extra: { severity: "ERROR", message: "eval() runs arbitrary code." } })) }));
`,
    { mode: 0o755 }
  );
  return bin;
}

const run = (dir, envPath) =>
  spawnSync("bash", ["-c", semgrepCheck({ defaultBranch: "main" }).cmd], { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: envPath } });

test("Gate A's semgrep check scans changed and new files with the factory and repo rules, and fails on findings", () => {
  const dir = repoWith({ "src/a.ts": "eval(x);\n", "README.md": "docs\n", ".factory/semgrep/repo.yml": "rules: []\n" });
  try {
    const res = run(dir, `${fakeSemgrep(dir)}${path.delimiter}${process.env.PATH}`);
    assert.equal(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stdout, /^src\/a\.ts:1 vf-no-eval \[ERROR\] eval\(\) runs arbitrary code\.$/m);
    assert.match(res.stdout, /nosemgrep/);
    const args = JSON.parse(fs.readFileSync(path.join(dir, ".args.json"), "utf8"));
    assert.ok(args.includes(".factory/semgrep"), "the repo's own rules are used");
    assert.ok(args.includes("--metrics=off") && args.includes("src/a.ts") && !args.includes("README.md"));
    assert.match(fs.readFileSync(path.join(dir, ".rules.yml"), "utf8"), /id: vf-no-eval/, "the factory baseline rules are passed");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the semgrep check passes when nothing relevant changed, skips without semgrep, and can be turned off", () => {
  const docsOnly = repoWith({ "docs/a.md": "x\n" });
  const code = repoWith({ "src/a.ts": "eval(x);\n" });
  const prev = process.env.FACTORY_SEMGREP;
  try {
    assert.equal(run(docsOnly, process.env.PATH).status, 0);
    const missing = run(code, "/usr/bin:/bin");
    assert.equal(missing.status, 0);
    assert.match(missing.stdout, /not installed here; rule checks skipped/);
    process.env.FACTORY_SEMGREP = "false";
    assert.equal(semgrepCheck({}), null);
  } finally {
    if (prev === undefined) delete process.env.FACTORY_SEMGREP;
    else process.env.FACTORY_SEMGREP = prev;
    fs.rmSync(docsOnly, { recursive: true, force: true });
    fs.rmSync(code, { recursive: true, force: true });
  }
});

test("only findings on lines the change added or modified block Gate A", async () => {
  const { newFindings } = (await import("../src/semgrep-findings.cjs")).default;
  const diff = ["diff --git a/src/old.ts b/src/old.ts", "--- a/src/old.ts", "+++ b/src/old.ts", "@@ -3 +3,2 @@", "-const b = 2;", "+const b = 3;", "+eval(added);"].join("\n");
  const finding = (file, line) => ({ path: file, start: { line }, end: { line }, check_id: "vf-no-eval", extra: { severity: "ERROR", message: "m" } });
  const kept = newFindings([finding("src/old.ts", 2), finding("src/old.ts", 4), finding("src/new.ts", 1)], diff, "src/new.ts\n");
  assert.deepEqual(kept.map((f) => `${f.path}:${f.start.line}`), ["src/old.ts:4", "src/new.ts:1"]);
});
