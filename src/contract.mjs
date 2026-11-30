// Sprint contract (Anthropic, "Harness design for long-running application development"): before building, the
// implementer proposes what it will change for each acceptance criterion and how it will prove it, a skeptical
// reviewer approves the plan or returns its objections once, and both the implementer and Gate B work from the agreed
// plan. Two short read-only runs that catch "built the wrong thing" before any code exists. FACTORY_SPRINT_CONTRACT=false
// turns it off.

const proposalPrompt = (criteria, issueText, objections = "") => [
  "You are planning an implementation before writing any code. Do not edit files.",
  "For each acceptance criterion, say what you will change (files, functions) and how you will prove it works (the test you will add, or the command and expected result).",
  objections ? `A reviewer rejected your previous plan. Address every objection:\n${objections}` : "",
  "## Issue", String(issueText || "").slice(0, 6000),
  "## Acceptance criteria", ...criteria.map((c) => `- ${c.id}: ${c.text}`),
  'End with one fenced JSON block: {"items":[{"id":"C1","change":"...","verify":"..."}]}',
].filter(Boolean).join("\n\n");

const reviewPrompt = (criteria, items) => [
  "You review an implementation plan before any code is written. Be skeptical: approve only if every criterion has a concrete change and a verification that would fail if the criterion were not met. Do not edit files.",
  "## Acceptance criteria", ...criteria.map((c) => `- ${c.id}: ${c.text}`),
  "## Proposed plan", ...items.map((i) => `- ${i.id}: change: ${i.change} | verify: ${i.verify}`),
  'End with one fenced JSON block: {"approved":true|false,"objections":["..."]}',
].join("\n\n");

const toItems = (json, criteria) => {
  const byId = new Map((Array.isArray(json?.items) ? json.items : []).map((i) => [String(i?.id || ""), i]));
  return criteria.map((c) => ({ id: c.id, change: String(byId.get(c.id)?.change || "").slice(0, 600), verify: String(byId.get(c.id)?.verify || "").slice(0, 600) }));
};
const complete = (items) => items.length > 0 && items.every((i) => i.change && i.verify);

/** The agreed plan as markdown, for the implementer prompt and Gate B. */
export function contractMarkdown(items, status) {
  return [`Status: ${status}`, ...items.map((i) => `- ${i.id}: ${i.change}\n  - Verify: ${i.verify}`)].join("\n");
}

/**
 * Propose, review, and revise once. Returns { markdown, status: "approved" | "revised" | "unreviewed", items } or null
 * when no usable plan came back (the pipeline continues without one).
 * @param {{ criteria: Array<{ id: string, text: string }>, issueText: string, propose: (prompt: string) => Promise<any>, review: (prompt: string) => Promise<any>, logger?: any }} input
 */
export async function negotiateContract({ criteria, issueText, propose, review, logger = null }) {
  if (!criteria?.length) return null;
  let items = toItems(await propose(proposalPrompt(criteria, issueText)), criteria);
  if (!complete(items)) return null;
  const verdict = await review(reviewPrompt(criteria, items)).catch(() => null);
  if (!verdict) return { items, status: "unreviewed", markdown: contractMarkdown(items, "unreviewed") };
  if (verdict.approved === true) return { items, status: "approved", markdown: contractMarkdown(items, "approved") };
  const objections = (Array.isArray(verdict.objections) ? verdict.objections : []).map((o) => `- ${String(o).slice(0, 300)}`).join("\n") || "- The plan was not specific enough.";
  logger?.info?.("sprint_contract_revision", { objections: objections.split("\n").length });
  const revised = toItems(await propose(proposalPrompt(criteria, issueText, objections)), criteria);
  if (complete(revised)) items = revised;
  return { items, status: "revised", markdown: `${contractMarkdown(items, "revised after review")}\n\nReviewer objections addressed:\n${objections}` };
}
