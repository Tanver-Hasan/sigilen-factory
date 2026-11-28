import { sendFactoryAlert } from "./alerts.mjs";
import { loadConfig } from "./config.mjs";
import { StateStore } from "./state.mjs";

// Step bodies of the durable workflows (workflows/*.ts). They run in the factory process with full Node access.

function withStore(fn) {
  const store = new StateStore(loadConfig().runtime.stateFile);
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

/** The owner has not decided yet: record it on the issue's timeline; after 7 days, also alert. */
export async function recordReminder(input, after) {
  withStore((s) => s.recordEvent(input.repo, input.issue, "reminder", { after, note: `No decision after ${after}` }));
  if (after === "7d") {
    await sendFactoryAlert({ event: "decision_waiting", title: `#${input.issue} has waited 7 days for your decision`, detail: input.title }).catch(() => {});
  }
}

export async function recordDecisionEvent(input, decided) {
  withStore((s) => s.recordEvent(input.repo, input.issue, "decision", { action: decided?.action || "unknown" }));
}

/** Issues waiting on the owner (each gets one durable decision run). */
export function waitingForOwner(items, repoFull) {
  return items.filter((it) => it.repo === repoFull && (it.stage === "needs_owner_approval" || it.stage === "blocked") && !it.deferred && !it.redesigning);
}
