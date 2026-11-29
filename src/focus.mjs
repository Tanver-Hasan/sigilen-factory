// Focus: the epic the owner told the factory to work on. Claiming already puts that epic first (pickNextClaim in
// orchestrator.mjs). This module covers work that was in flight before the focus was set, or that the workflow engine
// resumes after a restart: at the start of a pipeline step, such an issue gives its slot back when the focus epic has
// work waiting for one. Its work stays saved and it is resumed when the focus epic has nothing left to start.

const WAITING_FOR_A_SLOT = new Set(["queued", "approved", "implementing", "gate_a", "gate_a_passed", "gate_b", "gate_b_rework", "paused_rate_limit"]);
const names = (labels = []) => labels.map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean);

/** Everything the epic's issues wait for, through any number of steps. */
function neededBy(memberNumbers, items) {
  const byNumber = new Map(items.map((it) => [it.issueNumber, it]));
  const needed = new Set();
  const stack = [...memberNumbers];
  while (stack.length) {
    const n = stack.pop();
    for (const d of (byNumber.get(n)?.waitingOn || []).map(Number).filter(Boolean)) {
      if (needed.has(d)) continue;
      needed.add(d);
      stack.push(d);
    }
  }
  return needed;
}

/**
 * Should this issue, about to start a pipeline step, give its slot to the focus epic?
 * It yields at most once per focus epic (`item.yieldedToFocus`): if it is started again after that, the claim order
 * found nothing in the focus epic to start, and it must be allowed to finish.
 * @param {{ issueNumber: number, item?: any, focusEpic: number | null, members?: Array<{ number: number, state?: string, labels?: any[] }>,
 *           items?: any[], live?: Set<number>, labels: any, parkedLabels?: string[], slots?: { used: number, max: number } | null }} input
 * @returns {{ yield: boolean, because: string, waiting?: number[] }}
 */
export function shouldYieldToFocus({ issueNumber, item = null, focusEpic, members = [], items = [], live = new Set(), labels, parkedLabels = [], slots = null }) {
  if (process.env.FACTORY_FOCUS_PREEMPT === "false") return { yield: false, because: "preemption is off" };
  if (!focusEpic || members.length === 0) return { yield: false, because: "no focus epic" };
  const memberNumbers = new Set(members.map((m) => Number(m.number)));
  if (memberNumbers.has(issueNumber)) return { yield: false, because: "in the focus epic" };
  const needed = neededBy(memberNumbers, items);
  if (needed.has(issueNumber)) return { yield: false, because: "the focus epic waits for it" };
  if (Number(item?.yieldedToFocus) === Number(focusEpic)) return { yield: false, because: "already yielded once for this focus" };
  // A pull request is past the point of using a build slot for long; let it finish.
  if (item?.prNumber && !item?.draftPr) return { yield: false, because: "it already has a pull request" };
  // With a free slot nobody is being kept waiting.
  if (slots && slots.used < slots.max) return { yield: false, because: "a slot is free" };

  const byNumber = new Map(items.map((it) => [it.issueNumber, it]));
  const hands = new Set([labels.blocked, labels.needsApproval, labels.readyForReview, "deferred", "epic", ...parkedLabels]);
  const waiting = [];
  for (const m of members) {
    const n = Number(m.number);
    if (String(m.state || "OPEN").toUpperCase() !== "OPEN" || live.has(n)) continue;
    const it = byNumber.get(n);
    if (it?.deferred) continue;
    const ls = names(m.labels);
    if (ls.some((l) => hands.has(l)) && !ls.includes("unparked")) continue;
    if (it ? WAITING_FOR_A_SLOT.has(it.stage) : ls.includes(labels.queued)) waiting.push(n);
  }
  // Groundwork outside the epic that is ready to start counts as focus work too.
  for (const n of needed) {
    const it = byNumber.get(n);
    if (!it || it.deferred || live.has(n) || !WAITING_FOR_A_SLOT.has(it.stage)) continue;
    waiting.push(n);
  }
  if (waiting.length === 0) return { yield: false, because: "the focus epic has nothing waiting for a slot" };
  return { yield: true, because: `the focus epic #${focusEpic} has work waiting for a slot`, waiting: [...new Set(waiting)].sort((a, b) => a - b).slice(0, 8) };
}
