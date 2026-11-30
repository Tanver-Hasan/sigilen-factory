// Self-repair for failing steps: known errors get a known cure, and a step that keeps failing climbs a ladder
// (cure -> refresh the working folder -> report) instead of failing the same way on every pass.
// Nothing here calls a model.
import fs from "node:fs";
import path from "node:path";
import { runCmd } from "./exec.mjs";
import { clearBrokenWorktree, ensureWorkerOwnership, isUsableWorktree } from "./worktree.mjs";

/**
 * Errors with a repair that is safe to run without asking. `id` names the repair in logs and on the timeline.
 * @type {Array<{ id: string, match: RegExp, what: string }>}
 */
export const CURES = [
  { id: "recreate_worktree", match: /not a git repository|is not a working tree|not a valid git repo/i, what: "the working folder had lost its git link; it was replaced by a fresh checkout" },
  { id: "remove_stale_lock", match: /index\.lock|\.lock': File exists|Unable to create '.*\.lock'|another git process seems to be running/i, what: "a git lock file left by a killed process was removed" },
  { id: "prune_worktrees", match: /already checked out at|is already used by worktree|missing but already registered worktree|already registered worktree|is a missing but locked worktree/i, what: "git's list of worktrees was out of date; it was pruned" },
  { id: "fix_ownership", match: /EACCES|EPERM|permission denied|dubious ownership|insufficient permission/i, what: "files in the working folder belonged to the wrong user; ownership was reset" },
  { id: "prune_refs", match: /cannot lock ref|unable to resolve reference|bad object refs\/|reference broken|unable to update local ref/i, what: "a stale or broken git reference was pruned" },
];

/** The cure for this error text, or null. */
export function cureFor(errorText) {
  const text = String(errorText || "");
  return CURES.find((c) => c.match.test(text)) || null;
}

/**
 * What to do about the n-th failure in a row of one step with the same error.
 *  - "cure": a known error, and its cure has not been tried in this run of failures.
 *  - "refresh": second failure with no cure left to try: put the working folder back into a known state.
 *  - "report": the limit is reached: alert once, show it as stuck. (Coding steps are also handed to the research
 *    agent by the pipeline's own repeat-error stop.)
 *  - "retry": nothing else to do yet.
 * @param {{ count: number, cure: { id: string } | null, tried?: string[], limit?: number }} input
 * @returns {"cure" | "refresh" | "report" | "retry"}
 */
export function ladderRung({ count, cure, tried = [], limit = 3 }) {
  if (cure && !tried.includes(cure.id)) return "cure";
  if (count === 2 && !tried.includes("refresh")) return "refresh";
  if (count >= limit) return "report";
  return "retry";
}

const LOCK_MAX_AGE_MS = 10 * 60_000;

/** Remove git lock files nobody has touched for ten minutes (a live git process holds one for seconds). */
export function removeStaleLocks(gitDirs, { now = Date.now(), maxAgeMs = LOCK_MAX_AGE_MS } = {}) {
  const removed = [];
  for (const dir of gitDirs) {
    for (const name of ["index.lock", "HEAD.lock", "config.lock", "shallow.lock", "packed-refs.lock"]) {
      const file = path.join(dir, name);
      try {
        if (now - fs.statSync(file).mtimeMs >= maxAgeMs) {
          fs.rmSync(file, { force: true });
          removed.push(file);
        }
      } catch {
        // not there
      }
    }
  }
  return removed;
}

/** The git directories a worktree uses: the base repository's, and its own entry under .git/worktrees. */
function gitDirsFor(basePath, worktreePath) {
  const dirs = [path.join(basePath, ".git")];
  if (worktreePath) dirs.push(path.join(basePath, ".git", "worktrees", path.basename(worktreePath)));
  return dirs.filter((d) => fs.existsSync(d));
}

/**
 * Run one cure. Every cure is safe to repeat and none discards committed or pushed work.
 * `recreate_worktree` only removes a folder that is not a usable checkout (or, with `force`, one whose branch is
 * on GitHub: a pull request's working folder holds nothing that is not pushed).
 * @param {string} id
 * @param {{ basePath: string, worktreesDir: string, worktreePath?: string, force?: boolean, run?: typeof runCmd }} ctx
 * @returns {Promise<{ applied: boolean, detail?: string }>}
 */
export async function applyCure(id, { basePath, worktreesDir, worktreePath = "", force = false, run = runCmd }) {
  if (!basePath || !fs.existsSync(basePath)) return { applied: false, detail: "no base repository" };
  if (id === "recreate_worktree") {
    if (!worktreePath || !fs.existsSync(worktreePath)) {
      await run("git", ["-C", basePath, "worktree", "prune"], { timeoutMs: 30_000 });
      return { applied: true, detail: "pruned" };
    }
    if (!force && (await isUsableWorktree(worktreePath))) return { applied: false, detail: "the folder is a working checkout" };
    await clearBrokenWorktree(basePath, worktreesDir, worktreePath);
    return { applied: true, detail: "removed; the next attempt makes a fresh checkout" };
  }
  if (id === "remove_stale_lock") {
    const removed = removeStaleLocks(gitDirsFor(basePath, worktreePath));
    return { applied: removed.length > 0, detail: removed.length ? removed.map((f) => path.basename(f)).join(", ") : "no stale lock found" };
  }
  if (id === "prune_worktrees") {
    await run("git", ["-C", basePath, "worktree", "prune"], { timeoutMs: 30_000 });
    return { applied: true };
  }
  if (id === "fix_ownership") {
    if (worktreePath && fs.existsSync(worktreePath)) await ensureWorkerOwnership(worktreePath, { force: true }).catch(() => {});
    await ensureWorkerOwnership(path.join(basePath, ".git"), { force: true }).catch(() => {});
    return { applied: true };
  }
  if (id === "prune_refs") {
    await run("git", ["-C", basePath, "remote", "prune", "origin"], { timeoutMs: 60_000 });
    await run("git", ["-C", basePath, "worktree", "prune"], { timeoutMs: 30_000 });
    return { applied: true };
  }
  if (id === "refresh") {
    // No known cure: put everything a step depends on into a known state without touching the work itself.
    removeStaleLocks(gitDirsFor(basePath, worktreePath));
    await run("git", ["-C", basePath, "worktree", "prune"], { timeoutMs: 30_000 });
    if (worktreePath && fs.existsSync(worktreePath)) {
      if (!(await isUsableWorktree(worktreePath)) || force) await clearBrokenWorktree(basePath, worktreesDir, worktreePath);
      else await ensureWorkerOwnership(worktreePath, { force: true }).catch(() => {});
    }
    return { applied: true, detail: force ? "working folder dropped; the next attempt checks the pushed branch out again" : "locks, worktree list and ownership reset" };
  }
  return { applied: false, detail: "unknown cure" };
}

/**
 * Working folders on record that exist on disk but are not usable checkouts, for issues nothing is working on.
 * @param {{ items: any[], isBusy: (item: any) => boolean, usable?: (p: string) => Promise<boolean>, exists?: (p: string) => boolean }} input
 */
export async function brokenWorktrees({ items, isBusy, usable = isUsableWorktree, exists = fs.existsSync }) {
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const p = item?.worktreePath;
    if (!p || seen.has(p) || isBusy(item)) continue;
    seen.add(p);
    if (exists(p) && !(await usable(p))) out.push({ issueNumber: item.issueNumber, worktreePath: p });
  }
  return out;
}
