// Criteria status (Anthropic, "Effective harnesses for long-running agents": a feature list with a pass/fail status
// per item that agents may only flip after verifying, kept as JSON so they do not rewrite it). Before each implementer
// or fixer session the brief's acceptance criteria are written to .factory/criteria.json in the worktree, with the
// session's running notes in .factory/progress.md; both are git-excluded and never pushed. After the session the
// factory reads back only each criterion's status and evidence: changed, added or removed criterion text is ignored.
// Statuses live in factory state between sessions, and Gate B does not start while a criterion lacks passing evidence.
import fs from "node:fs";
import path from "node:path";
import { runCmd } from "./exec.mjs";

export const CRITERIA_FILE = ".factory/criteria.json";
export const PROGRESS_FILE = ".factory/progress.md";
const STATUSES = new Set(["pending", "passing", "failing"]);

/** The brief's criteria as [{ id, text }]: the stored list, or the "Definition of done" checklist in its markdown. */
export function criteriaFromBrief(taskBrief) {
  let list = Array.isArray(taskBrief?.criteriaList) ? taskBrief.criteriaList : [];
  if (!list.length && taskBrief?.markdown) {
    const section = String(taskBrief.markdown).split(/^### Definition of done\s*$/m)[1] || "";
    list = [...section.split(/^### /m)[0].matchAll(/^- \[[ x]\] (.+)$/gm)].map((m) => m[1].trim());
  }
  return list.filter(Boolean).slice(0, 12).map((text, i) => ({ id: `C${i + 1}`, text: String(text).slice(0, 400) }));
}

/** Base criteria with the saved status and evidence of each one whose text is unchanged. */
export function mergeStatuses(base, saved = []) {
  const byId = new Map((Array.isArray(saved) ? saved : []).map((c) => [c.id, c]));
  return base.map((c) => {
    const s = byId.get(c.id);
    return s && s.text === c.text ? { ...c, status: STATUSES.has(s.status) ? s.status : "pending", evidence: String(s.evidence || "") } : { ...c, status: "pending", evidence: "" };
  });
}

/** Write the criteria file and the progress note into the worktree; keep .factory/ out of commits and pushes. */
export async function materializeCriteria({ worktreePath, criteria, progress = "", run = runCmd }) {
  if (!worktreePath || !criteria?.length) return false;
  fs.mkdirSync(path.join(worktreePath, ".factory"), { recursive: true });
  fs.writeFileSync(path.join(worktreePath, CRITERIA_FILE), `${JSON.stringify({ criteria }, null, 2)}\n`);
  fs.writeFileSync(path.join(worktreePath, PROGRESS_FILE), progress || "# Progress\n\n(No sessions yet.)\n");
  const res = await run("git", ["-C", worktreePath, "rev-parse", "--git-path", "info/exclude"], { timeoutMs: 15_000 });
  const rel = String(res?.stdout || "").trim();
  if (res?.code === 0 && rel) {
    const file = path.isAbsolute(rel) ? rel : path.join(worktreePath, rel);
    const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    if (!/^\/?\.factory\/?$/m.test(current)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${current && !current.endsWith("\n") ? "\n" : ""}.factory/\n`);
    }
  }
  return true;
}

/** Read back statuses (only status and evidence may change) and the progress note after a session. */
export function readBackCriteria({ worktreePath, criteria }) {
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(worktreePath, CRITERIA_FILE), "utf8"));
  } catch {
    parsed = null;
  }
  const edited = new Map((Array.isArray(parsed?.criteria) ? parsed.criteria : []).map((c) => [c?.id, c]));
  let tampered = !parsed || edited.size !== criteria.length;
  const updated = criteria.map((c) => {
    const e = edited.get(c.id);
    if (!e) return c;
    if (e.text !== c.text) tampered = true;
    return { ...c, status: STATUSES.has(e.status) ? e.status : c.status, evidence: String(e.evidence || "").slice(0, 500) };
  });
  let progress = "";
  try {
    progress = fs.readFileSync(path.join(worktreePath, PROGRESS_FILE), "utf8").slice(-4000);
  } catch {
    progress = "";
  }
  return { criteria: updated, tampered, progress };
}

/** Criteria that are not passing with evidence: Gate B does not start while any remain. */
export function criteriaGap(criteria = []) {
  return criteria.filter((c) => c.status !== "passing" || !String(c.evidence || "").trim());
}

/** The session routine and the criteria, for the implementer and fixer prompts. */
export function criteriaPromptBlock(criteria = [], smokeCommand = "") {
  if (!criteria.length) return "";
  return [
    "## Session routine and acceptance criteria (mandatory)",
    `Start: read \`${CRITERIA_FILE}\` and \`${PROGRESS_FILE}\`, run \`git log --oneline -10\`${smokeCommand ? `, and run \`${smokeCommand}\`` : ""} before changing anything.`,
    `Work: one criterion at a time. Set a criterion's \`status\` to \`passing\` only after you verified it, and put the proof in \`evidence\` (test name, command and result, or file:line). Never edit, add or remove criterion text.`,
    `End: append to \`${PROGRESS_FILE}\` what you changed, what you verified, and what is left. These files are not committed.`,
    "",
    ...criteria.map((c) => `- ${c.id} [${c.status}] ${c.text}${c.evidence ? ` (evidence: ${c.evidence})` : ""}`),
    "",
  ].join("\n");
}
