import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCmd } from "./exec.mjs";
import { gitAuthArgs } from "./worktree.mjs";
import { scanDiffSecurity } from "./security-gate.mjs";

export const checkpointRef = (issueNumber) => `factory-checkpoint/issue-${issueNumber}`;
/**
 * The same checkpoint as a ref in the local repository (shared by all its worktrees). It keeps the commit from being
 * garbage-collected and lets the next attempt restore it when the push did not happen (GitHub unreachable, the
 * security scan held it back) or the fetch fails.
 */
export const localCheckpointRef = (issueNumber) => `refs/factory-checkpoint/issue-${issueNumber}`;
const IDENTITY = { GIT_AUTHOR_NAME: "VerifyX Factory", GIT_AUTHOR_EMAIL: "factory@localhost", GIT_COMMITTER_NAME: "VerifyX Factory", GIT_COMMITTER_EMAIL: "factory@localhost" };

/**
 * Snapshot the worktree (changed and new files, .gitignore respected) as a commit, using a temporary index so
 * the agent's files and index are untouched, and push it to the issue's checkpoint branch. Survives worktree
 * clean-up, blocks and factory restarts.
 */
export async function saveCheckpoint({ worktreePath, issueNumber, push = true, run = runCmd }) {
  if (!worktreePath || !fs.existsSync(worktreePath)) return { saved: false, reason: "no worktree" };
  const idx = path.join(os.tmpdir(), `vf-ckpt-${issueNumber}-${process.pid}-${Date.now()}`);
  const env = { ...process.env, ...IDENTITY, GIT_INDEX_FILE: idx };
  const git = (args, extra = {}) => run("git", ["-C", worktreePath, ...args], { timeoutMs: 60_000, ...extra });
  try {
    const head = String((await git(["rev-parse", "HEAD"])).stdout || "").trim();
    if (!head) return { saved: false, reason: "no HEAD" };
    await git(["read-tree", "HEAD"], { env });
    await git(["add", "-A"], { env });
    const tree = String((await git(["write-tree"], { env })).stdout || "").trim();
    const headTree = String((await git(["rev-parse", "HEAD^{tree}"])).stdout || "").trim();
    if (!tree || tree === headTree) return { saved: false, reason: "no changes" };
    const sha = String((await git(["commit-tree", tree, "-p", head, "-m", `wip(#${issueNumber}): factory checkpoint`], { env })).stdout || "").trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) return { saved: false, reason: "commit failed" };
    // Local first: the checkpoint is durable on this machine before (and whether or not) it reaches GitHub.
    const local = (await git(["update-ref", localCheckpointRef(issueNumber), sha])).code === 0;
    if (!push || process.env.FACTORY_DRY_RUN === "true") return { saved: true, pushed: false, local, sha };
    // Nothing leaves the sandbox unscanned: the same secret / supply-chain scan as the draft PR.
    const diff = await git(["diff", "--binary", head, sha]);
    const files = String((await git(["diff", "--name-only", head, sha])).stdout || "").split("\n").filter(Boolean);
    const scan = scanDiffSecurity({ diff: String(diff.stdout || ""), changedFiles: files, issueLabels: [] });
    if (!scan.passed) return { saved: true, pushed: false, local, sha, blocked: "security scan" };
    const res = await run("git", [...gitAuthArgs(), "-C", worktreePath, "push", "--quiet", "--force", "--no-verify", "origin", `${sha}:refs/heads/${checkpointRef(issueNumber)}`], { timeoutMs: 120_000 });
    return { saved: true, pushed: res.code === 0, local, sha };
  } finally {
    fs.rmSync(idx, { force: true });
  }
}

/**
 * Restore a previous attempt's checkpoint into a fresh worktree as uncommitted changes. Only the attempt's own
 * changes are applied (a 3-way patch), so newer commits on main are not reverted.
 */
export async function restoreCheckpoint({ worktreePath, issueNumber, run = runCmd }) {
  const git = (args, extra = {}) => run("git", ["-C", worktreePath, ...args], { timeoutMs: 120_000, ...extra });
  const fetched = await run("git", [...gitAuthArgs(), "-C", worktreePath, "fetch", "--quiet", "origin", `refs/heads/${checkpointRef(issueNumber)}`], { timeoutMs: 120_000 });
  const revParse = async (ref) => {
    const res = await git(["rev-parse", "-q", "--verify", `${ref}^{commit}`]);
    return res.code === 0 ? String(res.stdout || "").trim() : "";
  };
  const remoteSha = fetched.code === 0 ? await revParse("FETCH_HEAD") : "";
  const localSha = await revParse(localCheckpointRef(issueNumber));
  if (!remoteSha && !localSha) return { restored: false, reason: "no checkpoint" };
  // Both exist and differ: the newer one wins (a local checkpoint that was never pushed is the later work).
  let sha = remoteSha || localSha;
  if (remoteSha && localSha && remoteSha !== localSha) {
    const when = async (c) => Number(String((await git(["show", "-s", "--format=%ct", c])).stdout || "").trim()) || 0;
    if ((await when(localSha)) > (await when(remoteSha))) sha = localSha;
  }
  const source = sha === remoteSha ? "remote" : "local";
  const patch = await git(["diff", "--binary", `${sha}^`, sha]);
  if (patch.code !== 0 || !String(patch.stdout || "").trim()) return { restored: false, reason: "empty checkpoint" };
  const file = path.join(os.tmpdir(), `vf-ckpt-${issueNumber}-${Date.now()}.patch`);
  fs.writeFileSync(file, patch.stdout);
  try {
    const applied = await git(["apply", "--3way", "--whitespace=nowarn", file]);
    if (applied.code !== 0) return { restored: false, reason: String(applied.stderr || "apply failed").slice(0, 200), sha };
    await git(["reset", "--quiet"]);
    const files = String((await git(["status", "--porcelain"])).stdout || "").split("\n").filter(Boolean).length;
    return { restored: files > 0, sha, files, source };
  } finally {
    fs.rmSync(file, { force: true });
  }
}

/** The work reached a PR (or is finished): the checkpoint branch is no longer needed. */
export async function deleteCheckpoint({ basePath, issueNumber, run = runCmd }) {
  await run("git", ["-C", basePath, "update-ref", "-d", localCheckpointRef(issueNumber)], { timeoutMs: 30_000 }).catch(() => {});
  await run("git", [...gitAuthArgs(), "-C", basePath, "push", "--quiet", "origin", "--delete", checkpointRef(issueNumber)], { timeoutMs: 60_000 }).catch(() => {});
}
