import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { addedExports, findUnwiredExports } from "../src/wiring-check.mjs";

test("wiring check (#1161): a new export used only by tests is flagged; one with a production caller is not", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-wire-"));
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir, stdio: "pipe" }).toString();
  try {
    git("init", "-q");
    fs.mkdirSync(path.join(dir, "packages/server/src/lib"), { recursive: true });
    fs.writeFileSync(path.join(dir, "packages/server/src/lib/request-units.ts"), "export function recordRequestUnits() {}\nexport const meterName = 'ru';\n");
    fs.writeFileSync(path.join(dir, "packages/server/src/lib/request-units.test.ts"), "import { recordRequestUnits } from './request-units';\nrecordRequestUnits();\n");
    fs.writeFileSync(path.join(dir, "packages/server/src/dispatch.ts"), "import { meterName } from './lib/request-units';\nexport const x = meterName;\n");
    const diff = [
      "+++ b/packages/server/src/lib/request-units.ts",
      "+export function recordRequestUnits() {}",
      "+export const meterName = 'ru';",
      "+++ b/packages/server/src/lib/request-units.test.ts",
      "+export function helperOnlyInTests() {}",
      "+++ b/packages/server/src/index.ts",
      "+export function publicApi() {}",
    ].join("\n");
    assert.deepEqual(addedExports(diff).map((a) => a.name), ["recordRequestUnits", "meterName"], "tests and package entry points are not checked");
    const findings = await findUnwiredExports({ worktreePath: dir, diff });
    assert.deepEqual(findings.map((f) => f.name), ["recordRequestUnits"]);
    assert.match(findings[0].detail, /nothing outside tests uses it/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("wiring check never blocks when it cannot search (not a git checkout)", async () => {
  const findings = await findUnwiredExports({ worktreePath: "/nonexistent/worktree", diff: "+++ b/packages/server/src/token.ts\n+export const x = 1;\n" });
  assert.deepEqual(findings, []);
});

test("wiring check skips `export default` entry points (the platform calls them; nothing imports them)", () => {
  assert.deepEqual(addedExports("+++ b/packages/server/src/worker.ts\n+export default function handler() {}\n+export default class Entry {}\n"), []);
});

test("wiring check (#1040): packages/e2e helpers are not production wiring targets", () => {
  const diff = [
    "+++ b/packages/e2e/src/fixtures/flows.ts",
    "+export function gotoClientError() {}",
    "+export function clickAllowingClientError() {}",
    "+++ b/packages/e2e/src/lib/oauth.ts",
    "+export function requestDeviceCode() {}",
    "+++ b/packages/server/src/lib/real.ts",
    "+export function mustWire() {}",
  ].join("\n");
  assert.deepEqual(addedExports(diff).map((a) => a.name), ["mustWire"]);
});

test("wiring check (#1157): helpers used by their own (imported) module are not flagged; an unused export still is", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-wire2-"));
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir, stdio: "pipe" }).toString();
  try {
    git("init", "-q");
    fs.mkdirSync(path.join(dir, "packages/server/src/lib"), { recursive: true });
    fs.writeFileSync(path.join(dir, "packages/server/src/lib/d1-read-policy.ts"), [
      "export const REPLICA_READ_TABLES = new Set(['users']);",
      "// statementDestination is only mentioned in this comment elsewhere",
      "export function statementDestination(sql) { return REPLICA_READ_TABLES.has(sql) ? 'replica' : 'primary'; }",
      "export function withFlowReads(db) { return statementDestination(db); }",
    ].join("\n"));
    fs.writeFileSync(path.join(dir, "packages/server/src/index.ts"), "import { withFlowReads } from './lib/d1-read-policy.js';\nwithFlowReads('users');\n");
    fs.writeFileSync(path.join(dir, "packages/server/src/lib/tenant-databases.ts"), "export function routedSessionBookmark() { return null; }\n");
    const diff = [
      "+++ b/packages/server/src/lib/d1-read-policy.ts",
      "+export const REPLICA_READ_TABLES = new Set(['users']);",
      "+export function statementDestination(sql) {}",
      "+export function withFlowReads(db) {}",
      "+++ b/packages/server/src/lib/tenant-databases.ts",
      "+export function routedSessionBookmark() { return null; }",
    ].join("\n");
    const findings = await findUnwiredExports({ worktreePath: dir, diff });
    assert.deepEqual(findings.map((f) => f.name), ["routedSessionBookmark"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
