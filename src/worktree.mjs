import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { removeWorktreeSandbox } from "./drivers/sbx.mjs";
import { runCmd, runCmdOrThrow } from "./exec.mjs";
import { withRetry } from "./resilience.mjs";

// A fetch that failed for a reason a retry cannot fix (login, permissions, a repository that is gone).
const FETCH_NOT_RETRYABLE = /authentication failed|could not read username|permission denied|repository not found|40[134]|not a git repository/i;

const worktreeRefCounts = new Map();

export function getWorktreeRefCount(worktreePath) {
  return worktreeRefCounts.get(path.resolve(String(worktreePath || ""))) || 0;
}

export function resetWorktreeRefCounts() {
  worktreeRefCounts.clear();
}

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

export function gitAuthArgs() {
  if (!process.env.GH_TOKEN) return [];
  return ["-c", "credential.helper=!gh auth git-credential"];
}

export async function checkoutPrBranch(worktreePath, headRefName) {
  if (!headRefName) return;
  await runCmdOrThrow(
    "git",
    [...gitAuthArgs(), "fetch", "origin", `+refs/heads/${headRefName}:refs/remotes/origin/${headRefName}`],
    {
      cwd: worktreePath,
      timeoutMs: 60_000,
    }
  );
  await runCmdOrThrow("git", ["checkout", "-B", headRefName, `origin/${headRefName}`], {
    cwd: worktreePath,
    timeoutMs: 30_000,
  });
  await ensureWorkerOwnership(worktreePath, { force: true });
}

const FETCH_TTL_MS = 30_000;
const inFlightBaseFetches = new Map();
const lastBaseFetchAt = new Map();

/**
 * Worker containers run as non-root `factory` (uid/gid 1001) while the orchestrator
 * container runs as root (uid 0). Ensure cloned repos and worktrees are owned by
 * the worker uid/gid so workers can write files and run `pnpm install`.
 * Skips recursive chown when the directory is already owned by the worker uid
 * (avoids walking 100k+ files in `node_modules` on every resume).
 */
export async function ensureWorkerOwnership(targetPath, { force = false } = {}) {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) return;
  if (!targetPath || !fs.existsSync(targetPath)) return;
  const uid = Number.parseInt(process.env.FACTORY_WORKER_UID || "1001", 10);
  const gid = Number.parseInt(process.env.FACTORY_WORKER_GID || "1001", 10);
  if (!force) {
    try {
      const st = fs.statSync(targetPath);
      if (st.uid === uid && st.gid === gid) return;
    } catch {
      // Fall through to chown
    }
  }
  await runCmd("chown", ["-R", `${uid}:${gid}`, targetPath], { timeoutMs: 120_000 });
  // A worktree keeps its index, HEAD and merge state in <repo>/.git/worktrees/<name>, outside the folder. Git
  // commands the factory runs there as root (merging main in at the start of a step) leave those files owned by
  // root, and the agent's own git fetch and merge then fail with "Permission denied" (#490 stopped on it).
  const admin = worktreeAdminDir(targetPath);
  if (admin) await runCmd("chown", ["-R", `${uid}:${gid}`, admin], { timeoutMs: 60_000 });
}

/** The folder git keeps a worktree's own state in, read from the worktree's ".git" file; null for a plain repo. */
export function worktreeAdminDir(worktreePath) {
  try {
    const dotGit = path.join(worktreePath, ".git");
    if (!fs.statSync(dotGit).isFile()) return null;
    const m = fs.readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)\s*$/m);
    if (!m) return null;
    const dir = path.resolve(worktreePath, m[1].trim());
    return fs.existsSync(dir) ? dir : null;
  } catch {
    return null;
  }
}

/**
 * Maintain a warm local checkout of the target repo and spawn isolated worktrees
 * per subtask so concurrent or sequential runs never contaminate main.
 * Coalesces concurrent fetches and skips redundant fetches within a 30s TTL.
 */
export async function ensureBaseRepo(reposDir, repoConfig) {
  fs.mkdirSync(reposDir, { recursive: true });
  const basePath = path.join(reposDir, repoConfig.name);
  const cloneUrl = `https://github.com/${repoConfig.owner}/${repoConfig.name}.git`;

  if (!fs.existsSync(path.join(basePath, ".git"))) {
    await runCmdOrThrow("git", [...gitAuthArgs(), "clone", cloneUrl, basePath], {
      timeoutMs: 10 * 60 * 1000,
    });
    lastBaseFetchAt.set(basePath, Date.now());
    await ensureWorkerOwnership(basePath, { force: true });
    return basePath;
  }

  const now = Date.now();
  const lastFetch = lastBaseFetchAt.get(basePath) || 0;
  if (now - lastFetch >= FETCH_TTL_MS) {
    let fetchPromise = inFlightBaseFetches.get(basePath);
    if (!fetchPromise) {
      // Every new worktree and every resume passes through this fetch: a network blip must not fail the issue.
      fetchPromise = withRetry(
        () => runCmdOrThrow("git", [...gitAuthArgs(), "-C", basePath, "fetch", "origin", "--prune"], { timeoutMs: 5 * 60 * 1000 }),
        { attempts: Number(process.env.FACTORY_FETCH_ATTEMPTS) || 3, baseMs: 2000, maxMs: 20_000, rateLimitMinMs: 0, isRetryable: (err) => !FETCH_NOT_RETRYABLE.test(String(err?.message || "")) }
      )
        .then(() => {
          lastBaseFetchAt.set(basePath, Date.now());
        })
        .finally(() => {
          inFlightBaseFetches.delete(basePath);
        });
      inFlightBaseFetches.set(basePath, fetchPromise);
    }
    await fetchPromise;
    await ensureWorkerOwnership(path.join(basePath, ".git"), { force: true });
  } else {
    await ensureWorkerOwnership(basePath);
  }
  return basePath;
}

/** Is this folder a working git checkout? A folder can be left behind without its git link (see below). */
export async function isUsableWorktree(worktreePath) {
  if (!fs.existsSync(path.join(worktreePath, ".git"))) return false;
  const res = await runCmd("git", ["-C", worktreePath, "rev-parse", "--git-dir"], { timeoutMs: 15_000 });
  return res.code === 0;
}

/**
 * Take a folder that is not a working checkout out of the way, so a fresh one can be made at that path.
 * A removal that fails half way (a container still writing into node_modules) leaves the folder without its git
 * link. The folder used to be "resumed" as it was: every git command in it then failed with "not a git repository".
 * PR #1437 failed that way on every pass for ten hours (365 times), and the four issues waiting for it did not move.
 * A folder with no git link at all holds no work and is deleted; one with a dead link is kept under a .stale- name.
 */
export async function clearBrokenWorktree(basePath, worktreesDir, worktreePath) {
  const hadLink = fs.existsSync(path.join(worktreePath, ".git"));
  const aside = path.join(worktreesDir, `.stale-${path.basename(worktreePath)}-${Date.now()}`);
  let moved = false;
  try {
    fs.renameSync(worktreePath, aside);
    moved = true;
  } catch {
    await fs.promises.rm(worktreePath, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
  if (moved && !hadLink) void fs.promises.rm(aside, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  await runCmd("git", ["-C", basePath, "worktree", "prune"], { timeoutMs: 30_000 });
  return { aside: moved && hadLink ? aside : null };
}

/**
 * Drop git's record of a worktree whose folder is gone, so a new checkout can be made at that path.
 * A `git worktree add` cut off by a restart leaves its record locked ("initializing") with no folder. `git worktree
 * prune` skips locked records, so every later add failed with "already checked out at": PR #1347's PR Pilot run
 * failed that way every 10 minutes and the pull request never moved. Only the record for this path is unlocked.
 * @param {string} basePath
 * @param {string} worktreePath
 * @returns {Promise<boolean>} true when a stale record was found and cleared
 */
export async function clearStaleWorktreeRecord(basePath, worktreePath) {
  if (fs.existsSync(worktreePath)) return false;
  const list = await runCmd("git", ["-C", basePath, "worktree", "list", "--porcelain"], { timeoutMs: 30_000 });
  if (list.code !== 0) return false;
  const target = path.resolve(worktreePath);
  const registered = String(list.stdout || "")
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length).trim())
    .find((p) => path.resolve(p) === target);
  if (!registered) return false;
  await runCmd("git", ["-C", basePath, "worktree", "unlock", registered], { timeoutMs: 30_000 });
  await runCmd("git", ["-C", basePath, "worktree", "prune"], { timeoutMs: 30_000 });
  return true;
}

/**
 * The worktree path that has `branch` checked out, or null.
 * @param {string} basePath
 * @param {string} branch
 * @returns {Promise<string | null>}
 */
export async function worktreeHoldingBranch(basePath, branch) {
  const list = await runCmd("git", ["-C", basePath, "worktree", "list", "--porcelain"], { timeoutMs: 30_000 });
  if (list.code !== 0) return null;
  let current = null;
  for (const line of String(list.stdout || "").split("\n")) {
    if (line.startsWith("worktree ")) current = line.slice("worktree ".length).trim();
    else if (line.trim() === `branch refs/heads/${branch}` && current) return current;
  }
  return null;
}

export async function createIssueWorktree({ reposDir, worktreesDir, repoConfig, issueNumber, title, variant = "" }) {
  const basePath = await ensureBaseRepo(reposDir, repoConfig);
  fs.mkdirSync(worktreesDir, { recursive: true });

  // `variant` gives a parallel attempt (implementer race) its own branch and checkout.
  const suffix = variant ? `-${variant}` : "";
  let branch = `${buildBranchName(issueNumber, title)}${suffix}`;
  const worktreePath = path.join(worktreesDir, `${repoConfig.name}-issue-${issueNumber}${suffix}`);
  const baseRef = `origin/${repoConfig.defaultBranch}`;

  const refKey = path.resolve(worktreePath);
  const acquireRef = () => worktreeRefCounts.set(refKey, (worktreeRefCounts.get(refKey) || 0) + 1);

  // A symlink at the checkout path is never the factory's checkout (an agent made #1451's point at its race
  // partner's "-alt" folder, which was later removed). A dangling one reads as missing to fs.existsSync while git
  // refuses the path ("already exists"), so every attempt failed. A link holds no work: remove it.
  if (fs.lstatSync(worktreePath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    fs.unlinkSync(worktreePath);
    console.warn(JSON.stringify({ level: "warn", event: "worktree_symlink_removed", issue: issueNumber, worktreePath }));
  }
  if (fs.existsSync(worktreePath) && !(await isUsableWorktree(worktreePath))) {
    const cleared = await clearBrokenWorktree(basePath, worktreesDir, worktreePath);
    console.warn(JSON.stringify({ level: "warn", event: "worktree_broken_recreated", issue: issueNumber, worktreePath, keptAs: cleared.aside }));
  }
  if (fs.existsSync(worktreePath)) {
    await ensureWorkerOwnership(worktreePath);
    acquireRef();
    // Resume existing worktree cleanly if present (keeping its branch even if the issue title changed)
    const head = await runCmd("git", ["-C", worktreePath, "rev-parse", "--abbrev-ref", "HEAD"]);
    const currentBranch = head.code === 0 ? head.stdout.trim() : "";
    return {
      basePath,
      worktreePath,
      branch: currentBranch && currentBranch !== "HEAD" ? currentBranch : branch,
      resumed: true,
    };
  }

  if (await clearStaleWorktreeRecord(basePath, worktreePath)) {
    console.warn(JSON.stringify({ level: "warn", event: "worktree_stale_record_cleared", issue: issueNumber, worktreePath }));
  }

  // Check if branch already exists on origin (e.g. PR shepherd resuming)
  let remoteCheck = await runCmd("git", ["-C", basePath, "rev-parse", "--verify", `origin/${branch}`]);
  if (remoteCheck.code !== 0 && !suffix) {
    // The issue title may have changed since its branch was pushed: find it by issue number.
    const refs = await runCmd("git", ["-C", basePath, "for-each-ref", "--format=%(refname:short)", `refs/remotes/origin/factory/issue-${issueNumber}-*`]);
    const existing = String(refs.stdout || "").split("\n").map((r) => r.trim().replace(/^origin\//, "")).find(Boolean);
    if (existing) {
      branch = existing;
      remoteCheck = await runCmd("git", ["-C", basePath, "rev-parse", "--verify", `origin/${branch}`]);
    }
  }
  // The branch may already be checked out in another worktree: when the race partner ("-alt") won the implementer
  // race only its branch is pushed, and the lookup above finds it for the plain checkout. Adding it a second time
  // failed with "already checked out at …-alt" (#1143 sat for hours); continue in the checkout that holds it.
  // Only the plain checkout adopts a holder: a race variant that did would share the primary's folder, and the race
  // then deletes the loser's folder, which was the winner's too (#1143 looped four times that way).
  if (remoteCheck.code === 0 && !suffix) {
    const holder = await worktreeHoldingBranch(basePath, branch);
    if (holder && path.resolve(holder) !== path.resolve(worktreePath) && (await isUsableWorktree(holder))) {
      const holderKey = path.resolve(holder);
      worktreeRefCounts.set(holderKey, (worktreeRefCounts.get(holderKey) || 0) + 1);
      console.warn(JSON.stringify({ level: "warn", event: "worktree_reused_branch_holder", issue: issueNumber, branch, worktreePath: holder }));
      return { basePath, worktreePath: holder, branch, resumed: true };
    }
  }
  // A retry must not inherit a polluted branch (e.g. #1161: ~381 files vs main for a metering change): rebuild it from
  // main instead, keeping the old tip as a local backup ref.
  if (remoteCheck.code === 0 && (await branchIsPolluted(basePath, branch, baseRef))) {
    await runCmd("git", ["-C", basePath, "update-ref", `refs/factory-backup/issue-${issueNumber}`, `origin/${branch}`]);
    remoteCheck = { code: 1 };
  }
  if (remoteCheck.code === 0) {
    await runCmdOrThrow(
      "git",
      ["-C", basePath, "worktree", "add", "-B", branch, worktreePath, `origin/${branch}`],
      { timeoutMs: 120_000 }
    );
  } else if (!(await takeWarmWorktree({ basePath, worktreesDir, repoConfig, worktreePath, branch, baseRef }))) {
    await runCmdOrThrow(
      "git",
      ["-C", basePath, "worktree", "add", "-B", branch, worktreePath, baseRef],
      { timeoutMs: 120_000 }
    );
  }

  await ensureWorkerOwnership(worktreePath);
  await ensureWorkerOwnership(path.join(basePath, ".git"));
  acquireRef();
  return { basePath, worktreePath, branch, resumed: false };
}

/** Drop this worker's hold on a worktree but keep it on disk (paused work resumes from it later). */
export function releaseIssueWorktree(worktreePath) {
  const refKey = path.resolve(String(worktreePath || ""));
  const remaining = (worktreeRefCounts.get(refKey) || 0) - 1;
  if (remaining > 0) worktreeRefCounts.set(refKey, remaining);
  else worktreeRefCounts.delete(refKey);
}

export async function removeIssueWorktree(basePath, worktreePath, { force = false, logger = null } = {}) {
  if (!worktreePath) return { removed: false, reason: "missing_path" };
  const refKey = path.resolve(worktreePath);
  const currentRefs = worktreeRefCounts.get(refKey) || 0;
  const remaining = Math.max(0, currentRefs - 1);
  if (remaining > 0) {
    worktreeRefCounts.set(refKey, remaining);
    if (!force) {
      logger?.warn("worktree_collision_prevented", { worktreePath, remainingHolders: remaining });
      return { removed: false, reason: "still_in_use", remaining };
    }
  } else {
    worktreeRefCounts.delete(refKey);
  }
  if (process.env.FACTORY_EXECUTION_MODE === "sbx") {
    // The worktree's sandbox goes with it (sandboxes otherwise persist after the agent exits).
    await removeWorktreeSandbox(worktreePath).catch((err) =>
      logger?.warn("sbx_sandbox_remove_failed", { worktreePath, error: err instanceof Error ? err.message : String(err) })
    );
  }
  if (!fs.existsSync(worktreePath)) return { removed: false, reason: "not_found" };
  await runCmd("git", ["-C", basePath, "worktree", "remove", "--force", worktreePath], {
    timeoutMs: 60_000,
  });
  // The removal can stop half way and leave files behind (something was still writing). Finish it, so the path is
  // either a working checkout or absent, never a folder without its git link.
  if (fs.existsSync(worktreePath)) {
    await fs.promises.rm(worktreePath, { recursive: true, force: true, maxRetries: 3 }).catch((err) =>
      logger?.warn("worktree_remove_incomplete", { worktreePath, error: err instanceof Error ? err.message : String(err) })
    );
  }
  await runCmd("git", ["-C", basePath, "worktree", "prune"], { timeoutMs: 30_000 });
  return { removed: true };
}

/**
 * Resolve the commit a worktree's changes should be measured against: its merge-base with
 * `baseRef`. Diffing against the moving `origin/<default>` tip would report every upstream commit
 * that landed after the branch was cut as a change made by this branch (wrong merge-policy inputs,
 * false gate-integrity blocks, unstable checkpoint hashes). While a merge of the base branch is in
 * progress, MERGE_HEAD joins the computation so freshly merged upstream changes stay out too.
 */
export async function resolveDiffBase(worktreePath, baseRef) {
  const mergeHead = await runCmd("git", ["-C", worktreePath, "rev-parse", "-q", "--verify", "MERGE_HEAD"]);
  const heads = mergeHead.code === 0 ? ["HEAD", "MERGE_HEAD"] : ["HEAD"];
  const res = await runCmd("git", ["-C", worktreePath, "merge-base", baseRef, ...heads]);
  return (res.code === 0 && res.stdout.trim().split("\n")[0]) || baseRef;
}

export async function getDiffSummary(worktreePath, defaultBranch = "main") {
  // Stage untracked files with intent-to-add so diff includes newly created files
  await runCmd("git", ["-C", worktreePath, "add", "-N", "."]);
  const base = await resolveDiffBase(worktreePath, `origin/${defaultBranch}`);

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
    maxCaptureBytes: 32 * 1024 * 1024,
  });
  const maxDiffChars = 80_000;
  const diff =
    diffRes.stdout.length > maxDiffChars
      ? `${diffRes.stdout.slice(0, maxDiffChars)}\n... [diff truncated at ${maxDiffChars} chars]`
      : diffRes.stdout;

  // `diff` is the prompt-sized excerpt; `scanDiff` is the full diff for the deterministic secret scan. `contentHash`
  // addresses the whole change (tracked and new files, never the truncated excerpt), so recorded evidence is only
  // reused for exactly the code it was produced on.
  const contentHash = crypto.createHash("sha256").update(diffRes.stdout).digest("hex");
  return { changedFiles, linesChanged, diff, scanDiff: diffRes.stdout, contentHash };
}

/** Branches the factory may push: under FACTORY_BRANCH_PREFIX (factory/), never main or master. */
/**
 * A resumed branch that was cut from an older default branch misses fixes that landed since, and then fails checks
 * in code it never touched (#1155: a dashboard tsconfig fix on main, three commits ahead of the branch's base).
 * Merges the default branch in when the branch is behind. Uncommitted work (a restored checkpoint, an interrupted
 * run) is set aside and put back on top; if either step conflicts, everything is returned to how it was and the
 * conflict is left for the pull request stage.
 * @param {{ worktreePath: string, defaultBranch?: string, run?: typeof runCmd }} input
 */
export async function mergeDefaultBranchIfBehind({ worktreePath, defaultBranch = "main", run = runCmd }) {
  const git = (args, extra = {}) => run("git", ["-C", worktreePath, ...args], { timeoutMs: 120_000, ...extra });
  const out = async (args) => { const r = await git(args); return r.code === 0 ? String(r.stdout || "").trim() : null; };
  await run("git", [...gitAuthArgs(), "-C", worktreePath, "fetch", "--quiet", "origin", `+refs/heads/${defaultBranch}:refs/remotes/origin/${defaultBranch}`], { timeoutMs: 120_000 }).catch(() => null);
  const behind = Number(await out(["rev-list", "--count", `HEAD..origin/${defaultBranch}`]));
  if (!Number.isFinite(behind) || behind === 0) return { merged: false, behind: 0 };
  const before = await out(["rev-parse", "HEAD"]);
  const dirty = await out(["status", "--porcelain"]);
  if (dirty === null || !before) return { merged: false, behind, reason: "git status failed" };
  const gitName = process.env.FACTORY_GIT_NAME || "VerifyX Factory";
  const gitEmail = process.env.FACTORY_GIT_EMAIL || "verifyx-factory@users.noreply.github.com";
  const ident = ["-c", `user.name=${gitName}`, "-c", `user.email=${gitEmail}`, "-C", worktreePath];
  // The stash list is shared by every worktree of the repository and issues run in parallel, so the work is kept
  // as an unlisted stash commit (`stash create`) and applied by id. Staging everything first makes new files part
  // of it, and avoids "not uptodate" for files an agent added with `git add -N`.
  let saved = "";
  if (dirty !== "") {
    await git(["add", "-A"]);
    const made = await run("git", [...ident, "stash", "create"], { timeoutMs: 120_000 });
    saved = made.code === 0 ? String(made.stdout || "").trim() : "";
    if (!saved) {
      await git(["reset", "--quiet"]);
      return { merged: false, behind, reason: "could not set uncommitted work aside" };
    }
    await git(["reset", "--hard", "--quiet", before]);
  }
  const putBack = async () => {
    const applied = await git(["stash", "apply", "--quiet", saved]);
    await git(["reset", "--quiet"]);
    return applied.code === 0;
  };
  const stashed = saved !== "";
  const res = await run("git", [...ident, "merge", "--no-edit", "--no-verify", `origin/${defaultBranch}`], { timeoutMs: 120_000 });
  if (res.code !== 0) {
    const conflictedFiles = String((await out(["diff", "--name-only", "--diff-filter=U"])) || "").split(/\r?\n/).map((f) => f.trim()).filter(Boolean).slice(0, 40);
    await git(["merge", "--abort"]);
    if (stashed) await putBack();
    return { merged: false, behind, reason: "conflict", conflictedFiles };
  }
  if (stashed && !(await putBack())) {
    // The uncommitted work does not fit on the new base: go back to the old one and reapply it there.
    await git(["reset", "--hard", "--quiet", before]);
    await git(["clean", "-fd", "--quiet"]);
    const back = await putBack();
    return { merged: false, behind, reason: back ? "conflict with uncommitted work" : `conflict with uncommitted work; it is kept in commit ${saved}` };
  }
  return { merged: true, behind, ...(stashed ? { carriedUncommitted: true } : {}) };
}

export function assertPushableBranch(branch) {
  const prefix = process.env.FACTORY_BRANCH_PREFIX || "factory/";
  const b = String(branch || "");
  if (!b || b === "main" || b === "master" || !b.startsWith(prefix)) {
    throw new Error(`Refusing to push "${b}": the factory only pushes its own branches (${prefix}*), never main or master`);
  }
}

export async function commitAndPush(worktreePath, branch, commitMessage) {
  assertPushableBranch(branch);
  await runCmdOrThrow("git", ["-C", worktreePath, "add", "-A"]);
  const status = await runCmdOrThrow("git", ["-C", worktreePath, "status", "--porcelain"]);
  if (status.stdout.trim().length > 0) {
    const gitName = process.env.FACTORY_GIT_NAME || "VerifyX Factory";
    const gitEmail = process.env.FACTORY_GIT_EMAIL || "verifyx-factory@users.noreply.github.com";
    // Skip repo pre-commit hooks in the orchestrator container (Gate A already ran
    // full typecheck, tests, and audits inside the worker container; orchestrator has no pnpm).
    await runCmdOrThrow(
      "git",
      ["-c", `user.name=${gitName}`, "-c", `user.email=${gitEmail}`, "-C", worktreePath, "commit", "--no-verify", "-m", commitMessage],
      { timeoutMs: 120_000 }
    );
  }
  if (process.env.FACTORY_DRY_RUN === "true") return;
  const push = () => runCmd("git", [...gitAuthArgs(), "-C", worktreePath, "push", "--no-verify", "-u", "origin", branch], { timeoutMs: 120_000 });
  const first = await push();
  if (first.code === 0) return;
  const rejectedText = `${first.stderr || ""}\n${first.stdout || ""}`;
  // Someone else pushed to this branch (Devin's GitHub integration regenerating docs on #1434's draft PR): take their
  // commits in and push again. Without this every later push was rejected ("non-fast-forward") and the issue sat at
  // "Gate A passed" with nothing running. A conflict with their commits is left for the fixer, as before.
  if (/non-fast-forward|fetch first|\[rejected\]/i.test(rejectedText)) {
    const fetched = await runCmd("git", [...gitAuthArgs(), "-C", worktreePath, "fetch", "--no-tags", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { timeoutMs: 120_000 });
    if (fetched.code === 0) {
      const gitName = process.env.FACTORY_GIT_NAME || "VerifyX Factory";
      const gitEmail = process.env.FACTORY_GIT_EMAIL || "verifyx-factory@users.noreply.github.com";
      const merged = await runCmd("git", ["-c", `user.name=${gitName}`, "-c", `user.email=${gitEmail}`, "-C", worktreePath, "merge", "--no-edit", "--no-verify", `origin/${branch}`], { timeoutMs: 120_000 });
      if (merged.code === 0) {
        const second = await push();
        if (second.code === 0) {
          console.warn(JSON.stringify({ level: "warn", event: "push_integrated_remote_commits", branch }));
          return;
        }
      } else {
        await runCmd("git", ["-C", worktreePath, "merge", "--abort"]);
      }
    }
  }
  throw new Error(`Command failed (git push --no-verify -u origin ${branch} -> exit ${first.code}): ${String(first.stderr || first.stdout || "").trim().replace(/\s*\n\s*/g, " | ")}`);
}

const warmDir = (worktreesDir, repoConfig, i) => path.join(worktreesDir, `_warm-${repoConfig.name}-${i}`);

/** Use a pre-warmed checkout (deps installed) for a new issue, if one is ready; false when none is. */
async function takeWarmWorktree({ basePath, worktreesDir, repoConfig, worktreePath, branch, baseRef }) {
  for (let i = 0; i < 4; i++) {
    const warm = warmDir(worktreesDir, repoConfig, i);
    if (!fs.existsSync(path.join(warm, ".warm-ready"))) continue;
    const moved = await runCmd("git", ["-C", basePath, "worktree", "move", warm, worktreePath], { timeoutMs: 60_000 });
    if (moved.code !== 0) continue;
    fs.rmSync(path.join(worktreePath, ".warm-ready"), { force: true });
    const co = await runCmd("git", ["-C", worktreePath, "checkout", "-q", "-B", branch, baseRef], { timeoutMs: 120_000 });
    if (co.code === 0) return true;
    await runCmd("git", ["-C", basePath, "worktree", "remove", "--force", worktreePath]);
  }
  return false;
}

/**
 * Keep `count` checkouts of main ready (FACTORY_WARM_POOL, default 1): created detached at the latest main and,
 * with `install`, dependencies installed, so a new issue starts in seconds. Stale ones (main moved) are replaced.
 */
export async function ensureWarmWorktrees({ reposDir, worktreesDir, repoConfig, count = Number(process.env.FACTORY_WARM_POOL ?? 1), install = null }) {
  if (!(count > 0)) return [];
  const basePath = await ensureBaseRepo(reposDir, repoConfig);
  const main = (await runCmd("git", ["-C", basePath, "rev-parse", `origin/${repoConfig.defaultBranch}`])).stdout?.trim();
  const ready = [];
  for (let i = 0; i < Math.min(count, 4); i++) {
    const warm = warmDir(worktreesDir, repoConfig, i);
    const marker = path.join(warm, ".warm-ready");
    if (fs.existsSync(marker) && fs.readFileSync(marker, "utf8").trim() === main) {
      ready.push(warm);
      continue;
    }
    if (fs.existsSync(warm)) await runCmd("git", ["-C", basePath, "worktree", "remove", "--force", warm]);
    const add = await runCmd("git", ["-C", basePath, "worktree", "add", "--detach", warm, `origin/${repoConfig.defaultBranch}`], { timeoutMs: 120_000 });
    if (add.code !== 0) continue;
    await ensureWorkerOwnership(warm);
    if (install && !(await install(warm).catch(() => false))) continue;
    fs.writeFileSync(marker, main || "");
    ready.push(warm);
  }
  return ready;
}

/** True when a branch's diff against main is far larger than one issue's change (FACTORY_POLLUTED_DIFF_FILES, 150). */
export async function branchIsPolluted(basePath, branch, baseRef, limit = Number(process.env.FACTORY_POLLUTED_DIFF_FILES) || 150) {
  const res = await runCmd("git", ["-C", basePath, "diff", "--name-only", `${baseRef}...origin/${branch}`], { timeoutMs: 60_000 });
  if (res.code !== 0) return false;
  return String(res.stdout || "").split("\n").filter(Boolean).length > limit;
}
