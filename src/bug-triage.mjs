// Bug triage before implementing (after Uber's managed agents that debug incoming bugs): a bug issue first gets a
// read-only triage pass: repro steps, suspected files, likely cause, the failing test to add, severity and missing
// information. The result is posted on the issue and handed to the implementer.
import { renderPrompt } from "./config.mjs";
import { invokeAgent } from "./drivers/index.mjs";
import { extractFinalJson } from "./gates.mjs";

export function isBugIssue(issue) {
  const labels = (issue?.labels || []).map((l) => String(typeof l === "string" ? l : l?.name || "").toLowerCase());
  return labels.some((l) => l === "bug" || l === "type:bug" || l === "kind/bug") || /^\s*(\[bug\]|bug:)/i.test(String(issue?.title || ""));
}

/** The triage block (markdown) for the issue comment and the implementer prompt. */
export function formatTriage(t) {
  const list = (xs) => (Array.isArray(xs) ? xs.filter(Boolean).map(String) : []);
  const steps = list(t?.repro_steps);
  const files = list(t?.suspected_files);
  const missing = list(t?.missing_info);
  return [
    "### Factory triage",
    t?.severity ? `**Severity (suggested):** ${String(t.severity)}` : "",
    t?.likely_cause ? `**Likely cause:** ${String(t.likely_cause).slice(0, 600)}` : "",
    steps.length ? `**Repro steps:**\n${steps.slice(0, 10).map((s, i) => `${i + 1}. ${s}`).join("\n")}` : "",
    files.length ? `**Suspected files:** ${files.slice(0, 8).map((f) => `\`${f}\``).join(", ")}` : "",
    t?.test_to_add ? `**Test to add first:** ${String(t.test_to_add).slice(0, 400)}` : "",
    missing.length ? `**Missing information:** ${missing.slice(0, 5).join("; ")}` : "",
  ].filter(Boolean).join("\n\n");
}

/** Runs the triage agent; returns { triage, markdown } or null when the agent fails or answers nothing usable. */
export async function triageBug({ config, state, logger, issue, contextPack, worktreePath, baseRepoPath }) {
  const prompt = renderPrompt("bug-triage", { CONTEXT_PACK: contextPack || "(none)", ISSUE_NUMBER: issue.number, ISSUE_TITLE: issue.title || "", ISSUE_BODY: issue.body || "(no description)" });
  const res = await invokeAgent({ config, state, logger, role: "verifier", tier: "standard", prompt, worktreePath, baseRepoPath, readOnly: true }).catch(() => null);
  const triage = res?.ok ? extractFinalJson(res.stdout) : null;
  if (!triage || (!triage.likely_cause && !(triage.repro_steps || []).length && !(triage.suspected_files || []).length)) return null;
  return { triage, markdown: formatTriage(triage) };
}
