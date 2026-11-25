import fs from "node:fs";
import path from "node:path";
import { runCmd, runCmdOrThrow } from "./exec.mjs";

export function slugify(text, maxLen = 36) {
  return String(text || "task")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen) || "task";
}

export function buildBranchName(issueNumber, title) {
  return `factory/issue-${issueNumber}-${slugify(title)}`;
}

/**
 * Maintain a warm local checkout of the target repo and spawn isolated worktrees
 * per subtask so concurrent or sequential runs never contaminate main.
 */
export async function ensureBaseRepo(reposDir, repoConfig) {
  fs.mkdirSync(reposDir, { recursive: true });
  const basePath = path.join(reposDir, repoConfig.name);
  const cloneUrl = `https://github.com/${repoConfig.owner}/${repoConfig.name}.git`;

  if (!fs.existsSync(path.join(basePath, ".git"))) {
    await runCmdOrThrow("git", ["clone", cloneUrl, basePath], { timeoutMs: 10 * 60 * 1000 });
  } else {
    await runCmdOrThrow("git", ["-C", basePath, "fetch", "origin", "--prune"], {
      timeoutMs: 5 * 60 * 1000,
    });
  }
  return basePath;
}

export async function createIssueWorktree({ reposDir, worktreesDir, repoConfig, issueNumber, title }) {
  const basePath = await ensureBaseRepo(reposDir, repoConfig);
  fs.mkdirSync(worktreesDir, { recursive: true });

  const branch = buildBranchName(issueNumber, title);
  const worktreePath = path.join(worktreesDir, `${repoConfig.name}-issue-${issueNumber}`);
  const baseRef = `origin/${repoConfig.defaultBranch}`;

  if (fs.existsSync(worktreePath)) {
    // Resume existing worktree cleanly if present
    return { basePath, worktreePath, branch, resumed: true };
  }

  // Check if branch already exists on origin (e.g. PR shepherd resuming)
  const remoteCheck = await runCmd("git", ["-C", basePath, "rev-parse", "--verify", `origin/${branch}`]);
  if (remoteCheck.code === 0) {
    await runCmdOrThrow(
      "git",
      ["-C", basePath, "worktree", "add", "-B", branch, worktreePath, `origin/${branch}`],
      { timeoutMs: 120_000 }
    );
  } else {
    await runCmdOrThrow(
      "git",
      ["-C", basePath, "worktree", "add", "-B", branch, worktreePath, baseRef],
      { timeoutMs: 120_000 }
    );
  }

  return { basePath, worktreePath, branch, resumed: false };
}

export async function removeIssueWorktree(basePath, worktreePath) {
  if (!worktreePath || !fs.existsSync(worktreePath)) return;
  await runCmd("git", ["-C", basePath, "worktree", "remove", "--force", worktreePath], {
    timeoutMs: 60_000,
  });
  await runCmd("git", ["-C", basePath, "worktree", "prune"], { timeoutMs: 30_000 });
}

export async function getDiffSummary(worktreePath, defaultBranch = "main") {
  const base = `origin/${defaultBranch}`;
  // Stage untracked files with intent-to-add so diff includes newly created files
  await runCmd("git", ["-C", worktreePath, "add", "-N", "."]);

  const filesRes = await runCmdOrThrow("git", ["-C", worktreePath, "diff", "--name-only", base]);
  const changedFiles = filesRes.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  const numstatRes = await runCmdOrThrow("git", ["-C", worktreePath, "diff", "--numstat", base]);
  let linesChanged = 0;
  for (const line of numstatRes.stdout.split("\n")) {
    const [added, deleted] = line.split("\t");
    const a = Number.parseInt(added, 10);
    const d = Number.parseInt(deleted, 10);
    if (Number.isFinite(a)) linesChanged += a;
    if (Number.isFinite(d)) linesChanged += d;
  }

  const diffRes = await runCmdOrThrow("git", ["-C", worktreePath, "diff", base], {
    timeoutMs: 60_000,
  });
  const maxDiffChars = 80_000;
  const diff =
    diffRes.stdout.length > maxDiffChars
      ? `${diffRes.stdout.slice(0, maxDiffChars)}\n... [diff truncated at ${maxDiffChars} chars]`
      : diffRes.stdout;

  return { changedFiles, linesChanged, diff };
}

export async function commitAndPush(worktreePath, branch, commitMessage) {
  await runCmdOrThrow("git", ["-C", worktreePath, "add", "-A"]);
  const status = await runCmdOrThrow("git", ["-C", worktreePath, "status", "--porcelain"]);
  if (status.stdout.trim().length > 0) {
    await runCmdOrThrow("git", ["-C", worktreePath, "commit", "-m", commitMessage], {
      timeoutMs: 120_000,
    });
  }
  await runCmdOrThrow("git", ["-C", worktreePath, "push", "-u", "origin", branch], {
    timeoutMs: 120_000,
  });
}
