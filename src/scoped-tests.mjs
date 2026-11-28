/**
 * Gate A test scope. The package plan marks every transitive dependent as a
 * test target, which runs thousands of files. This selects only tests for
 * files that actually changed.
 */

export function colocatedTestCandidates(file) {
  const normalized = String(file || "").replaceAll("\\", "/");
  const codeExt = /\.(tsx?|jsx?|mjs|cjs)$/;
  const testFile = /\.(?:test|spec)\.(tsx?|jsx?|mjs|cjs)$/;
  if (!codeExt.test(normalized) || testFile.test(normalized)) return [];
  const stem = normalized.replace(codeExt, "");
  return [`${stem}.test.ts`, `${stem}.test.tsx`, `${stem}.spec.ts`];
}

/**
 * @param {{ changedFiles?: string[], exists?: (path: string) => boolean }} input
 * @returns {string[]} vitest path arguments
 */
export function selectScopedTestPaths({ changedFiles = [], exists } = {}) {
  const codeExt = /\.(tsx?|jsx?|mjs|cjs)$/;
  const testFile = /\.(?:test|spec)\.(tsx?|jsx?|mjs|cjs)$/;
  const packageDirOf = (file) => String(file || "").match(/^packages\/([^/]+)\//)?.[1] || "";
  const files = [
    ...new Set(
      changedFiles.map((file) => String(file || "").replaceAll("\\", "/").trim()).filter(Boolean)
    ),
  ];
  const paths = [];
  const seen = new Set();
  const add = (filePath) => {
    if (!filePath || seen.has(filePath)) return;
    seen.add(filePath);
    paths.push(filePath);
  };
  const present = (filePath) => (typeof exists === "function" ? exists(filePath) : true);
  const packagesNeedingFallback = new Set();

  for (const file of files) {
    if (!file.startsWith("packages/")) continue;
    if (testFile.test(file)) {
      if (present(file)) add(file);
      continue;
    }
    if (!codeExt.test(file)) continue;
    const found = colocatedTestCandidates(file).filter((candidate) => present(candidate));
    if (found.length > 0) {
      for (const candidate of found) add(candidate);
      continue;
    }
    const dir = packageDirOf(file);
    if (dir) packagesNeedingFallback.add(dir);
  }

  if (paths.length > 40) {
    const dirs = new Set(paths.map(packageDirOf).filter(Boolean));
    return [...dirs].map((dir) => `packages/${dir}/src`);
  }

  for (const dir of packagesNeedingFallback) {
    if (paths.some((filePath) => filePath.startsWith(`packages/${dir}/`))) continue;
    add(`packages/${dir}/src`);
  }
  return paths;
}

const RUNNER = `
let changedFiles = [];
try {
  const tracked = cp.execFileSync("git", ["diff", "--name-only", "origin/main"], { encoding: "utf8" });
  const untracked = cp.execFileSync("git", ["ls-files", "--others", "--exclude-standard"], { encoding: "utf8" });
  changedFiles = (tracked + "\\n" + untracked).split(/\\r?\\n/).map((line) => line.trim()).filter(Boolean);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
const paths = selectScopedTestPaths({
  changedFiles,
  exists: (filePath) => fs.existsSync(filePath),
});
if (paths.length === 0) {
  console.log("No changed package tests; skipping affected-test");
  process.exit(0);
}
console.log("> pnpm exec vp test run --maxWorkers=2 --bail=5 " + paths.join(" "));
cp.execFileSync("pnpm", ["exec", "vp", "test", "run", "--maxWorkers=2", "--bail=5", ...paths], { stdio: "inherit" });
// Flake check: new or changed test files must pass on every re-run, not just once.
const changedTests = changedFiles.filter((f) => /\.(?:test|spec)\.(tsx?|jsx?|mjs|cjs)$/.test(f) && f.startsWith("packages/") && fs.existsSync(f));
for (let run = 2; run <= REPEAT && changedTests.length > 0; run++) {
  console.log("> flake check " + run + "/" + REPEAT + ": " + changedTests.join(" "));
  try {
    cp.execFileSync("pnpm", ["exec", "vp", "test", "run", "--maxWorkers=2", ...changedTests], { stdio: "inherit" });
  } catch {
    console.error("FLAKY: the changed tests passed once and failed on run " + run + " of " + REPEAT + ": " + changedTests.join(", ") + ". Make them deterministic (no timing, ordering or shared state).");
    process.exit(1);
  }
}
if (changedTests.length > 0 && REPEAT > 1) console.log("Changed tests passed " + REPEAT + "/" + REPEAT + " runs: " + changedTests.join(", "));
`;

export function renderAffectedTestCommand(repeat = Math.max(1, Number(process.env.FACTORY_TEST_REPEAT ?? 3) || 1)) {
  const body = [
    'import fs from "node:fs";',
    'import cp from "node:child_process";',
    `const REPEAT = ${repeat};`,
    colocatedTestCandidates.toString(),
    selectScopedTestPaths.toString(),
    RUNNER.trim(),
  ].join("\n");
  return `node --input-type=module <<'VF_SCOPED_TEST'\n${body}\nVF_SCOPED_TEST`;
}
