import fs from "node:fs";
import path from "node:path";
import { runCmdOrThrow } from "./exec.mjs";
import { gitAuthArgs } from "./worktree.mjs";

let queue = Promise.resolve();
const serial = (fn) => {
  const next = queue.then(fn, fn);
  queue = next.catch(() => {});
  return next;
};

/** The default branch's current commit on GitHub (cheap; no fetch). */
export async function currentMainSha(config, repoConfig) {
  const base = path.join(config.runtime.reposDir, repoConfig.name);
  const branch = repoConfig.defaultBranch || "main";
  const { stdout } = await runCmdOrThrow("git", [...gitAuthArgs(), "-C", base, "ls-remote", "origin", `refs/heads/${branch}`], { timeoutMs: 60_000 });
  return String(stdout).split(/\s+/)[0] || "";
}

/**
 * A read-only checkout of the latest default branch, shared by the coordinator (to judge whether issues can be
 * built on main today) and the PR shepherd (to check whether a CI failure also happens on main).
 */
export function ensureMainWorktree(config, repoConfig) {
  return serial(async () => {
    const base = path.join(config.runtime.reposDir, repoConfig.name);
    const branch = repoConfig.defaultBranch || "main";
    const dir = path.join(config.runtime.worktreesDir || path.join(config.runtime.reposDir, ".worktrees"), `${repoConfig.name}-main-readonly`);
    await runCmdOrThrow("git", [...gitAuthArgs(), "-C", base, "fetch", "--quiet", "origin", branch], { timeoutMs: 180_000 });
    if (!fs.existsSync(path.join(dir, ".git"))) {
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      await runCmdOrThrow("git", ["-C", base, "worktree", "add", "--force", "--detach", dir, `origin/${branch}`], { timeoutMs: 180_000 });
    } else {
      await runCmdOrThrow("git", ["-C", dir, "checkout", "--quiet", "--force", "--detach", `origin/${branch}`], { timeoutMs: 120_000 });
    }
    const sha = String((await runCmdOrThrow("git", ["-C", dir, "rev-parse", "HEAD"], { timeoutMs: 30_000 })).stdout).trim();
    return { path: dir, basePath: base, sha };
  });
}

/** Run a CI reproduction on the latest default branch: does the same test fail there too? */
export async function reproduceOnMain({ config, repoConfig, files, reproduce }) {
  const main = await ensureMainWorktree(config, repoConfig);
  const res = await reproduce({ config, repoConfig, wt: { worktreePath: main.path, basePath: main.basePath }, ciLogs: "", files });
  return { ...res, sha: main.sha };
}
