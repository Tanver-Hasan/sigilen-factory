// Gate B checks its own findings before they can block (after Uber's uReview, which filters findings so engineers
// keep trusting them). Deterministic: a finding that cites a file that is neither in the worktree nor in the change
// cannot be acted on (a wrong or invented path) and is dropped; one that cites a line past the end of its file is kept
// with a note. Optional (FACTORY_GATE_B_VALIDATE=true): a cheap second model pass confirms each remaining serious
// finding against the cited code. Kept/dropped counts per category feed the scorecard.
import fs from "node:fs";
import path from "node:path";
import { readJsonFile, writeJsonAtomic } from "./atomic-file.mjs";

const SERIOUS = new Set(["blocker", "major"]);
// The finding says something that should exist does not: the cited path is then expected to be absent.
const MISSING_FILE_IS_THE_POINT = /\bmissing\b|\babsent\b|does not exist|doesn't exist|not (?:been )?(?:added|created|found|present|included|implemented)|should (?:exist|be added|be created)|\bno (?:unit |regression )?tests?\b/i;

/** A coarse category for a finding, from its own fields and words. */
export function categorizeFinding(d = {}) {
  const t = `${d.category || ""} ${d.rule || ""} ${d.issue || ""} ${d.file || ""}`.toLowerCase();
  if (/secur|auth|token|secret|tenant|inject|xss|csrf|ssrf|crypto|permission/.test(t)) return "security";
  if (/wir(e|ing)|unused export|not called|dead code/.test(t)) return "wiring";
  if (/\btest|coverage|assert/.test(t)) return "tests";
  if (/\bui\b|screen|console|dashboard|\.tsx\b|nav/.test(t)) return "ui";
  if (/threat model|threats\.json/.test(t)) return "threat_model";
  if (/type|any\b|zod|schema/.test(t)) return "types";
  if (/doc|readme|comment/.test(t)) return "docs";
  return "correctness";
}

function lineCount(file) {
  try {
    return fs.readFileSync(file, "utf8").split("\n").length;
  } catch {
    return null;
  }
}

/** Checks each finding against the worktree. Returns { verdict, dropped, notes, flippedToPass, stats }. */
export function checkFindings({ verdict, worktreePath, changedFiles = [] }) {
  const changed = new Set((changedFiles || []).map(String));
  const kept = [];
  const dropped = [];
  const stats = {};
  const bump = (cat, key) => ((stats[cat] ||= { kept: 0, dropped: 0 })[key] += 1);
  for (const d of Array.isArray(verdict?.defects) ? verdict.defects : []) {
    const file = String(d?.file || "").replace(/^\.?\//, "").split(":")[0];
    const cat = categorizeFinding(d);
    if (file && worktreePath && !changed.has(file) && !fs.existsSync(path.join(worktreePath, file))) {
      // Fail closed: a security finding is never dropped by this check, and neither is one whose point is that the
      // file is missing (a test or module that should have been added). Both stay, with a note for the fixer.
      if (cat === "security" || MISSING_FILE_IS_THE_POINT.test(`${d?.issue || ""} ${d?.fix || ""}`)) {
        kept.push({ ...d, note: `cited file ${file} is not in the worktree or the change` });
        bump(cat, "kept");
        continue;
      }
      dropped.push({ ...d, droppedBecause: `cited file ${file} is not in the worktree or the change` });
      bump(cat, "dropped");
      continue;
    }
    const lines = file && worktreePath ? lineCount(path.join(worktreePath, file)) : null;
    const note = lines !== null && Number(d?.line) > lines + 5 ? `cited line ${d.line} is past the end of ${file} (${lines} lines)` : null;
    kept.push(note ? { ...d, note } : d);
    bump(cat, "kept");
  }
  if (dropped.length === 0) return { verdict, dropped, flippedToPass: false, stats };
  const criteriaOk = (verdict.criteria || []).every((c) => ["PASS", "DEFERRED"].includes(String(c?.status || "").toUpperCase()));
  const droppedSerious = dropped.some((d) => SERIOUS.has(String(d?.severity).toLowerCase()));
  const keptSerious = kept.some((d) => SERIOUS.has(String(d?.severity).toLowerCase()));
  const flippedToPass = verdict.verdict !== "PASS" && criteriaOk && droppedSerious && !keptSerious;
  const note = `${dropped.length} finding(s) dropped by the factory's finding check: ${dropped.map((d) => d.droppedBecause).join("; ")}`.slice(0, 600);
  return {
    verdict: { ...verdict, defects: kept, verdict: flippedToPass ? "PASS" : verdict.verdict, summary: `${verdict.summary || ""}${verdict.summary ? " " : ""}(${note})`, droppedFindings: dropped },
    dropped,
    flippedToPass,
    stats,
  };
}

const statsFile = (stateFile) => path.join(path.dirname(stateFile), "gate-b-findings.json");

export function recordFindingStats(stateFile, stats) {
  if (!stateFile || !stats || Object.keys(stats).length === 0) return;
  const stored = readJsonFile(statsFile(stateFile), null);
  const data = stored && typeof stored === "object" ? stored : {};
  for (const [cat, s] of Object.entries(stats)) {
    const cur = (data[cat] ||= { kept: 0, dropped: 0 });
    cur.kept += s.kept || 0;
    cur.dropped += s.dropped || 0;
  }
  writeJsonAtomic(statsFile(stateFile), data);
}

export function readFindingStats(stateFile) {
  try {
    return JSON.parse(fs.readFileSync(statsFile(stateFile), "utf8"));
  } catch {
    return {};
  }
}

/** Cited code (±8 lines) for each serious finding, for the optional model pass. */
export function citedSnippets(worktreePath, defects = []) {
  return defects.map((d, index) => {
    const file = String(d?.file || "").split(":")[0];
    let snippet = "";
    try {
      const lines = fs.readFileSync(path.join(worktreePath, file), "utf8").split("\n");
      const at = Math.max(1, Number(d?.line) || 1);
      snippet = lines.slice(Math.max(0, at - 9), at + 8).map((l, i) => `${Math.max(1, at - 8) + i}: ${l}`).join("\n");
    } catch {}
    return { index, severity: d?.severity, file, line: d?.line, issue: String(d?.issue || "").slice(0, 400), snippet: snippet.slice(0, 2500) };
  });
}

const PATH_IN_TEXT = /(?:[\w.-]+\/)+[\w.-]+\.(?:md|mdx|json|ya?ml|toml|ts|tsx|js|mjs|cjs|sql|tf)\b|\b(?:AGENTS|CLAUDE)\.md\b|\.mcp\.json\b/g;

/**
 * Findings that ask for a change to a file this issue is not allowed to change (a research-owned design document,
 * an agent guide) can never be fixed by the implementer: the deterministic gates put any such edit back. Leaving
 * them in the verdict made the review and those gates contradict each other, and the issue went round until it
 * blocked (#997 over AGENTS.md, #1130 over a design document, three and four times). They are taken out of the
 * verdict here, by rule, and returned as follow-ups for someone who may make them.
 * A finding is taken out when the file it cites is protected, or, when it cites none, when every file its text
 * names is protected. If no blocker or major finding is left, the verdict passes.
 * @param {{ verdict: any, isProtected: (file: string) => boolean }} input
 */
export function dropUnfixableFindings({ verdict, isProtected }) {
  const defects = Array.isArray(verdict?.defects) ? verdict.defects : [];
  const kept = [];
  const followUps = [];
  for (const d of defects) {
    const cited = String(d?.file || "").replace(/^\.?\//, "").split(":")[0].trim();
    const named = [...new Set(String(`${d?.issue || ""} ${d?.fix || ""}`).match(PATH_IN_TEXT) || [])];
    const unfixable = cited ? isProtected(cited) : named.length > 0 && named.every((p) => isProtected(p));
    if (unfixable) followUps.push({ ...d, file: cited || named[0], droppedBecause: `${cited || named.join(", ")} may not be changed by this issue` });
    else kept.push(d);
  }
  if (followUps.length === 0) return { verdict, followUps, flippedToPass: false };
  const keptSerious = kept.some((d) => SERIOUS.has(String(d?.severity || "major").toLowerCase()));
  const flippedToPass = String(verdict?.verdict || "").toUpperCase() !== "PASS" && !keptSerious;
  const note = `${followUps.length} finding(s) concern files this issue may not change (${[...new Set(followUps.map((f) => f.file))].join(", ")}) and were recorded as follow-ups instead of blocking it`;
  return {
    verdict: { ...verdict, defects: kept, verdict: flippedToPass ? "PASS" : verdict.verdict, summary: `${verdict.summary || ""}${verdict.summary ? " " : ""}(${note})`.slice(0, 4000), followUpFindings: followUps },
    followUps,
    flippedToPass,
  };
}

/**
 * Plan steps that would edit a protected file are replaced by one step that says not to.
 * @param {string[]} plan
 * @param {(file: string) => boolean} isProtected
 */
export function keepPlanOffProtectedFiles(plan, isProtected) {
  const steps = Array.isArray(plan) ? plan : [];
  const touched = new Set();
  const kept = steps.filter((step) => {
    const named = (String(step).match(PATH_IN_TEXT) || []).filter((p) => isProtected(p));
    for (const p of named) touched.add(p);
    return named.length === 0;
  });
  if (touched.size === 0) return { plan: steps, removed: [] };
  const files = [...touched];
  return {
    plan: [`Do not edit ${files.join(", ")}: this issue may not change ${files.length === 1 ? "that file" : "those files"}, and the checks put any edit back. What they should say is recorded as a follow-up.`, ...(kept.length ? kept : ["Change nothing else: keep the code, tests and threat-model entries as they are on the branch, so the change can be reviewed again."])],
    removed: files,
  };
}

const MOVED_OUT = /split[\s_-]?off|out of scope (?:for|of|in) this|out of (?:this|the) (?:PR|pull request|change|issue)['’]?s? (?:slice|scope)|explicitly out of scope|moved (?:to|into) (?:the |an? )?(?:owner|follow-?up|separate|other|rollout|later)|\bre-?scop(?:e|ed|ing)\b|(?:deferred|tracked|moved) (?:to|in) #\d+/i;

/**
 * A criterion the task brief or the research agent moved to another issue (split off, or re-scoped to a follow-up)
 * is not this change's to meet. Reviewers marked such criteria FAIL ("explicitly out of scope for this PR, split off
 * per the brief"), and the combined verdict failed a change both reviewers called complete: #1099 three times, #1155
 * twice. A criterion counts as moved when its evidence says so and the move is on record: the factory recorded a
 * split-off for the issue, or the evidence names the issue it went to.
 * @param {{ verdict: any, hasSplitOff?: boolean }} input
 */
export function acceptMovedCriteria({ verdict, hasSplitOff = false }) {
  const criteria = Array.isArray(verdict?.criteria) ? verdict.criteria : [];
  const moved = [];
  const next = criteria.map((c) => {
    const st = String(c?.status || "").toUpperCase();
    if (st === "PASS") return c;
    const text = `${c?.evidence || ""} ${c?.note || ""}`;
    if (!MOVED_OUT.test(text) || !(hasSplitOff || /#\d+/.test(text))) return c;
    moved.push(String(c?.criterion || ""));
    return { ...c, status: "SPLIT_OFF" };
  });
  if (moved.length === 0) return { verdict, moved, flippedToPass: false };
  const failing = next.some((c) => !["PASS", "DEFERRED", "SPLIT_OFF"].includes(String(c?.status || "").toUpperCase()));
  const serious = (Array.isArray(verdict?.defects) ? verdict.defects : []).some((d) => SERIOUS.has(String(d?.severity || "major").toLowerCase()));
  const flippedToPass = String(verdict?.verdict || "").toUpperCase() !== "PASS" && !failing && !serious;
  const note = `${moved.length} criterion/criteria belong to work moved to another issue and were not counted against this change`;
  return {
    verdict: { ...verdict, criteria: next, verdict: flippedToPass ? "PASS" : verdict.verdict, summary: `${verdict.summary || ""}${verdict.summary ? " " : ""}(${note})`.slice(0, 4000) },
    moved,
    flippedToPass,
  };
}
