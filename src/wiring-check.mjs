import fs from "node:fs";
import path from "node:path";
import { runCmd } from "./exec.mjs";

// "Built but not wired" (e.g. #1161: a meter only called from tests, a helper with no route caller) is the most
// common reason Gate B rejects otherwise-finished work. This deterministic, 0-token check catches it first.
const TEST_FILE = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$|\.test-support\.[cm]?[jt]sx?$/;
// Browser / package E2E helpers live under packages/e2e — they are the product of an e2e issue, not
// server production wiring (#1040 flagged gotoClientError / requestDeviceCode as "unwired").
const TEST_ONLY_PACKAGE = /^packages\/e2e(\/|$)/;
const PROD_SOURCE = /^packages\/[^/]+\/src\/.+\.[cm]?[jt]sx?$/;
const PUBLIC_ENTRY = /\/src\/index\.[cm]?[jt]sx?$/;

/** Exported functions, classes and constants the diff adds to production source (not tests, not package entries). */
export function addedExports(diff = "") {
  const added = [];
  let file = null;
  for (const line of String(diff).split("\n")) {
    const header = line.match(/^\+\+\+ b\/(.+)$/);
    if (header) {
      file = header[1];
      continue;
    }
    if (!file || !PROD_SOURCE.test(file) || TEST_FILE.test(file) || TEST_ONLY_PACKAGE.test(file) || PUBLIC_ENTRY.test(file)) continue;
    // `export default` is an entry point (a Worker's handler, a page) that the platform calls; nothing imports it.
    const m = line.match(/^\+export\s+(?:async\s+)?(?:function\*?|class|const|let)\s+([A-Za-z_$][\w$]*)/);
    if (m && !added.some((a) => a.name === m[1])) added.push({ name: m[1], file });
  }
  return added;
}

/** New exports that nothing outside tests (and outside their own file) uses. */
export async function findUnwiredExports({ worktreePath, diff, run = runCmd, limit = 40 }) {
  const findings = [];
  for (const { name, file } of addedExports(diff).slice(0, limit)) {
    const res = await run("git", ["-C", worktreePath, "grep", "-l", "-w", "--untracked", name, "--", "packages", ":(exclude)*.test.*", ":(exclude)*.spec.*"], { timeoutMs: 30_000 }).catch(() => ({ code: -1, stdout: "" }));
    // git grep: 0 = found, 1 = nothing found; anything else means it could not check, which must not block.
    if (res.code !== 0 && res.code !== 1) continue;
    const users = String(res.stdout || "").split("\n").map((f) => f.trim()).filter((f) => f && f !== file && !TEST_FILE.test(f));
    // A helper the module itself uses (exported only so tests can reach it) is wired through the module: only the top
    // of an unused chain is reported (#1157: helpers of an imported module were flagged).
    if (users.length === 0 && usedInOwnFile(worktreePath, file, name)) continue;
    if (users.length === 0 && (await importedOnlyByTests(worktreePath, file, run))) {
      // Test-only helpers living in production source (#1042: type-resolution probes): they cannot be wired, so the
      // fix is to move them next to the tests, not to call them from production.
      const base = path.basename(file).replace(/\.[cm]?[jt]sx?$/, "");
      findings.push({ file, name, testOnly: true, detail: `\`${name}\` in ${file} is only used by tests, and no production code imports this module. It is a test helper: move it into a test-support file next to the tests (e.g. ${base}.test-support${path.extname(file)}) and import it from there, instead of keeping it in production source.` });
      continue;
    }
    if (users.length === 0) {
      findings.push({ file, name, detail: `\`${name}\` is exported from ${file} but nothing outside tests uses it. Wire it into the production path the issue needs (route, handler, dispatcher, binding) or remove it.` });
    }
  }
  return findings;
}

/** True when `name` appears in its own file beyond its definition (used by the module itself). */
function usedInOwnFile(worktreePath, file, name) {
  try {
    const text = fs.readFileSync(path.join(worktreePath, file), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
    return (text.match(new RegExp(`(?<![\\w$])${name.replace(/[$]/g, "\\$")}(?![\\w$])`, "g")) || []).length >= 2;
  } catch {
    return false;
  }
}

/** True when the module is imported by test files only (or by nothing at all outside its own directory's tests). */
async function importedOnlyByTests(worktreePath, file, run) {
  const base = path.basename(file).replace(/\.[cm]?[jt]sx?$/, "");
  const res = await run("git", ["-C", worktreePath, "grep", "-l", "--untracked", "-E", `from ['"][^'"]*/${base}(\\.[cm]?[jt]sx?)?['"]`, "--", "packages"], { timeoutMs: 30_000 }).catch(() => ({ code: 2, stdout: "" }));
  if (res.code !== 0) return false;
  const importers = String(res.stdout || "").split("\n").map((f) => f.trim()).filter((f) => f && f !== file);
  return importers.length > 0 && importers.every((f) => TEST_FILE.test(f));
}
