// The owner's priority order: epics in order, and single issues pinned ahead of them. Kept in focus.json next to
// the state file, edited through POST /api/focus ({ epicOrder: [...], issues: [...] }).
import fs from "node:fs";
import path from "node:path";

/**
 * @param {string} stateFile
 * @returns {{ epics: number[], pinned: number[] }}
 */
export function readEpicOrder(stateFile) {
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(path.dirname(stateFile), "focus.json"), "utf8"));
    const nums = (list) => (Array.isArray(list) ? list.map(Number).filter((n) => Number.isInteger(n) && n > 0) : []);
    return { epics: nums(saved?.epicOrder), pinned: nums(saved?.focusIssues) };
  } catch {
    return { epics: [], pinned: [] };
  }
}

/**
 * Epics to take work from, in order: the focus epic first, then the owner's list, each once.
 * @param {number | null | undefined} focusEpic
 * @param {number[]} epicOrder
 */
export function orderedEpics(focusEpic, epicOrder = []) {
  const out = [];
  for (const n of [focusEpic, ...epicOrder]) if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
  return out;
}

/**
 * Can a pinned issue be started now? Open, not waiting for the owner, not blocked, not deferred, and not already
 * running or claimed. A pinned issue is the owner's explicit choice, so parking labels do not hold it back.
 * @param {{ issue: any, item?: any, labels: Record<string, string>, running?: boolean }} input
 */
export function pinnedStartable({ issue, item = null, labels, running = false }) {
  if (!issue || String(issue.state || "OPEN").toUpperCase() !== "OPEN" || running) return false;
  const names = (issue.labels || []).map((l) => (typeof l === "string" ? l : l?.name));
  if ([labels.blocked, labels.needsApproval, "deferred", "epic"].some((l) => l && names.includes(l))) return false;
  if (item?.deferred) return false;
  if (item && ["pr_open", "ready_for_review", "merged", "monitoring_deploy", "deployed", "completed", "needs_owner_approval", "blocked"].includes(item.stage)) return false;
  return true;
}
