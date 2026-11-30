// Pause: the owner stops all agent work and keeps it. Nothing new starts, running agents are stopped, and what they
// had done is saved to each issue's checkpoint branch; the server stays up. Resume continues every issue from its
// saved work (an implementer in its own session). The state is the "work" switch, so it survives a restart.

import { isOn, setSwitch } from "./switches.mjs";

/** True while the owner has paused all work. */
export const isPaused = (stateFile) => Boolean(stateFile) && !isOn(stateFile, "work");

export const PAUSED_MESSAGE = "paused by the owner: the run was stopped and its work is saved";

/** Thrown where an agent run is refused or cut off by a pause. It says nothing about the issue or the CLI. */
export function pausedError() {
  return Object.assign(new Error(PAUSED_MESSAGE), { paused: true });
}

/** @param {string} stateFile @param {boolean} paused */
export function setPaused(stateFile, paused) {
  setSwitch(stateFile, "work", !paused);
  return isPaused(stateFile);
}

/** Stages in which an issue has unfinished work in a worktree. */
export const WORK_IN_PROGRESS = ["implementing", "gate_a", "gate_b", "gate_b_rework", "gate_a_passed", "creating_pr"];

/**
 * Save the unfinished work of every issue that has some, and say what was saved.
 * @param {{ items: any[], worktreeFor: (item: any) => string, exists: (dir: string) => boolean, save: (input: { worktreePath: string, issueNumber: number }) => Promise<any>, record?: (item: any, patch: any) => void, now?: () => string }} input
 */
export async function saveWorkInProgress({ items, worktreeFor, exists, save, record = () => {}, now = () => new Date().toISOString() }) {
  const out = [];
  for (const it of items.filter((x) => WORK_IN_PROGRESS.includes(x.stage))) {
    const worktreePath = worktreeFor(it);
    record(it, { interruptedAt: now() });
    if (!exists(worktreePath)) {
      out.push({ issue: it.issueNumber, saved: false, why: "no worktree (its work is already on its checkpoint branch, or nothing was written yet)" });
      continue;
    }
    const r = await save({ worktreePath, issueNumber: it.issueNumber }).catch((err) => ({ saved: false, error: String(err?.message || err) }));
    if (r?.saved) record(it, { checkpointSha: r.sha, checkpointAt: now(), checkpointOnGithub: Boolean(r.pushed) });
    out.push({ issue: it.issueNumber, saved: Boolean(r?.saved), onGithub: Boolean(r?.pushed), why: r?.saved ? (r.pushed ? "" : `saved on this machine only (${r.blocked ? `not pushed: ${r.blocked}` : "the push to GitHub failed"})`) : r?.reason || r?.error || r?.blocked || "nothing to save" });
  }
  return out;
}
