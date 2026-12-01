// Screenshots of changed screens for Gate B (after Uber's end-to-end PRs with visual validation). Opt-in per repo:
//   "uiScreenshots": { "command": "node scripts/ui-screenshots.mjs", "outDir": ".factory/screenshots", "paths": ["packages/ui/"] }
// When a change touches the repo's uiPackages, the command runs in the same sandbox as Gate A with
// FACTORY_CHANGED_FILES (one path per line) and FACTORY_SCREENSHOT_DIR set, and writes PNGs there. Gate B gets the list
// and checks the screens against the acceptance criteria. The directory is git-excluded, so it is never committed or
// reviewed as part of the diff.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { runInSandbox } from "./drivers/sandbox.mjs";

export function touchesUi(repoConfig, changedFiles = []) {
  const ui = Array.isArray(repoConfig?.uiPackages) ? repoConfig.uiPackages : [];
  return ui.length > 0 && changedFiles.some((f) => ui.some((p) => String(f).startsWith(`${p}/`)));
}

/**
 * True when the screenshot command should run: `uiScreenshots.paths` (path prefixes, for screens served by packages
 * that are not console packages, such as a server's hosted pages) when set, otherwise the repo's uiPackages. The
 * command still decides which screens a change affects. uiPackages keeps its own meaning for the UI coverage check.
 */
export function screenshotsApply(repoConfig, changedFiles = []) {
  const paths = Array.isArray(repoConfig?.uiScreenshots?.paths) ? repoConfig.uiScreenshots.paths.filter(Boolean) : [];
  if (paths.length) return changedFiles.some((f) => paths.some((p) => String(f).startsWith(String(p))));
  return touchesUi(repoConfig, changedFiles);
}

function excludeFromGit(worktreePath, dir) {
  try {
    const common = execFileSync("git", ["-C", worktreePath, "rev-parse", "--git-common-dir"], { encoding: "utf8" }).trim();
    const exclude = path.resolve(worktreePath, common, "info", "exclude");
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
    if (!current.split("\n").includes(`${dir}/`)) fs.appendFileSync(exclude, `${current.endsWith("\n") || !current ? "" : "\n"}${dir}/\n`);
  } catch {
    // not a git worktree: nothing to exclude
  }
}

/** Runs the repo's screenshot command for a UI change; returns the PNG paths (relative to the worktree). */
export async function captureUiScreenshots({ config, repoConfig, worktreePath, baseRepoPath, changedFiles = [], sandboxRunner = runInSandbox }) {
  const cfg = repoConfig?.uiScreenshots;
  if (!cfg?.command || !worktreePath || !screenshotsApply(repoConfig, changedFiles)) return { ran: false, files: [] };
  const outDir = String(cfg.outDir || ".factory/screenshots").replace(/\/+$/, "");
  excludeFromGit(worktreePath, outDir.split("/")[0]);
  fs.rmSync(path.join(worktreePath, outDir), { recursive: true, force: true });
  fs.mkdirSync(path.join(worktreePath, outDir), { recursive: true });
  const res = await sandboxRunner({
    runtime: config.runtime,
    worktreePath,
    baseRepoPath,
    shellCmd: cfg.command,
    readOnly: false,
    extraEnv: { FACTORY_CHANGED_FILES: changedFiles.join("\n"), FACTORY_SCREENSHOT_DIR: outDir },
    timeoutMs: (Number(cfg.timeoutMin) || 10) * 60_000,
  }).catch((err) => ({ code: 1, stderr: String(err) }));
  const files = fs.existsSync(path.join(worktreePath, outDir))
    ? fs.readdirSync(path.join(worktreePath, outDir)).filter((f) => /\.png$/i.test(f)).sort().slice(0, 20).map((f) => `${outDir}/${f}`)
    : [];
  return { ran: true, ok: res.code === 0, files, error: res.code === 0 ? null : String(res.stderr || res.stdout || "").slice(-400) };
}

/** The Gate B prompt section for the screenshots ("" when there are none). */
export function screenshotsSection(shots) {
  if (!shots?.ran) return "";
  if (!shots.files.length) return `## Screenshots of the changed screens\nThe screenshot command ran but produced no screenshots${shots.error ? ` (${shots.error.replace(/\s+/g, " ").slice(0, 200)})` : ""}. Review the UI from the code.`;
  return `## Screenshots of the changed screens\nOpen each image and check the screens against the acceptance criteria: missing screens or navigation, broken layout, wrong copy, and missing loading, empty or error states.\n${shots.files.map((f) => `- ${f}`).join("\n")}`;
}
