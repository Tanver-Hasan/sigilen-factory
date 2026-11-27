import fs from "node:fs";
import path from "node:path";

/**
 * Deterministic checks for a draft plan (a "Gate A for plans"). Errors are sent back to the
 * planner automatically to repair; anything left is shown on the subtask in the approval panel.
 */

const PATH_TOKEN = /`([^`\s]+\/[^`\s]*\.[A-Za-z0-9]+|[^`\s/]+\.(?:ts|tsx|js|mjs|cjs|json|go|sql|md|yaml|yml|toml))`/g;

/** File paths a subtask names (backticked), and whether each is marked as new. */
export function extractPlanFiles(body) {
  const files = [];
  for (const line of String(body || "").split("\n")) {
    const isNew = /\((new|new file|create[ds]?)\)|\bnew file\b/i.test(line);
    for (const match of line.matchAll(PATH_TOKEN)) files.push({ path: match[1].replace(/^\.\//, ""), isNew });
  }
  const seen = new Map();
  for (const f of files) seen.set(f.path, (seen.get(f.path)?.isNew ?? false) || f.isNew);
  return [...seen.entries()].map(([p, isNew]) => ({ path: p, isNew }));
}

function dependsClosure(subtasks) {
  const byId = new Map(subtasks.map((s) => [s.id, s]));
  const memo = new Map();
  const visit = (id, stack = new Set()) => {
    if (memo.has(id)) return memo.get(id);
    if (stack.has(id)) return new Set(["__cycle__"]);
    stack.add(id);
    const out = new Set();
    for (const dep of byId.get(id)?.depends_on || []) {
      out.add(dep);
      for (const d of visit(dep, stack)) out.add(d);
    }
    stack.delete(id);
    memo.set(id, out);
    return out;
  };
  return new Map(subtasks.map((s) => [s.id, visit(s.id)]));
}

/** Waves of subtasks that can run in parallel (wave 1 has no dependencies, and so on). */
export function planWaves(subtasks) {
  const waves = [];
  const placed = new Map();
  let remaining = [...subtasks];
  while (remaining.length > 0 && waves.length < 50) {
    const wave = remaining.filter((s) => (s.depends_on || []).every((d) => placed.has(d) || !subtasks.some((x) => x.id === d)));
    if (wave.length === 0) break;
    wave.forEach((s) => placed.set(s.id, waves.length + 1));
    waves.push(wave.map((s) => s.id));
    remaining = remaining.filter((s) => !placed.has(s.id));
  }
  return waves;
}

/**
 * @param {any} plan
 * @param {{ basePath?: string | null, readiness?: ((issue: any) => { ready: boolean, reasons?: string[] }) | null }} [options]
 */
export function lintPlan(plan, { basePath = null, readiness = null } = {}) {
  const errors = [];
  const warnings = [];
  const subtasks = Array.isArray(plan?.subtasks) ? plan.subtasks : [];
  const err = (subtask, message) => errors.push({ subtask, message });
  const warn = (subtask, message) => warnings.push({ subtask, message });
  if (!plan?.epic?.title) err(null, "The epic has no title.");
  if (subtasks.length === 0) err(null, "The plan has no subtasks.");

  const ids = subtasks.map((s) => s.id);
  ids.forEach((id, idx) => {
    if (!id) err(`#${idx + 1}`, "Subtask has no id.");
    else if (ids.indexOf(id) !== idx) err(id, "Duplicate subtask id.");
  });
  for (const s of subtasks) {
    for (const dep of s.depends_on || []) if (!ids.includes(dep)) err(s.id, `Depends on unknown subtask ${dep}.`);
  }
  // Existing issues to update must be real issue numbers, each used once.
  const seenIssues = new Map();
  const checkExisting = (owner, value) => {
    if (value === undefined || value === null || value === "") return;
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) return err(owner, `existing_issue must be an issue number (got ${JSON.stringify(value)}).`);
    if (seenIssues.has(n)) return err(owner, `Issue #${n} is also updated by ${seenIssues.get(n) || "the epic"}.`);
    seenIssues.set(n, owner);
  };
  checkExisting(null, plan?.epic?.existing_issue);
  for (const s of subtasks) checkExisting(s.id, s.existing_issue);

  const closure = dependsClosure(subtasks);
  for (const [id, deps] of closure) if (deps.has("__cycle__") || deps.has(id)) err(id, "Dependency cycle.");

  let maxMigration = -1;
  const migrationsDir = basePath ? path.join(basePath, "migrations") : null;
  if (migrationsDir && fs.existsSync(migrationsDir)) {
    for (const f of fs.readdirSync(migrationsDir)) {
      const n = Number(/^(\d+)/.exec(f)?.[1]);
      if (Number.isFinite(n)) maxMigration = Math.max(maxMigration, n);
    }
  }
  const migrationOwners = new Map();
  const filesById = new Map();

  for (const s of subtasks) {
    const body = String(s.body || "");
    const criteria = (body.match(/^\s*[-*]\s*\[ \]\s+\S/gm) || []).length;
    if (!/acceptance criteria/i.test(body) || criteria < 2) err(s.id, "Needs an Acceptance criteria section with at least 2 testable `- [ ]` items.");
    for (const line of body.split("\n").filter((l) => /^\s*- \[ \]/.test(l))) {
      if (/\b(measur\w+|benchmark\w*|load[- ]test\w*)\b/i.test(line) && /\b(production|tenants?|regions?|before and after|live|real|deployed|staging|canary)\b/i.test(line)) {
        warn(s.id, `"${line.replace(/^\s*- \[ \]\s*/, "").slice(0, 80)}" needs a live system; put it under an "After deploy" heading, not the acceptance criteria.`);
      }
    }
    const files = extractPlanFiles(body);
    filesById.set(s.id, files.map((f) => f.path));
    if (files.length === 0) err(s.id, "Names no files: list the exact files to change in backticks (mark new ones with (new)).");
    // Small subtasks ship much faster (shorter gates and reviews, fewer conflicts).
    if (files.length > 20) err(s.id, `Touches ${files.length} files; split it into smaller subtasks (at most ~20 files each).`);
    else if (files.length > 12) warn(s.id, `Touches ${files.length} files; consider splitting it.`);
    if (basePath) {
      for (const f of files) {
        if (!f.isNew && !fs.existsSync(path.join(basePath, f.path))) err(s.id, `File not found in the repo: ${f.path} (mark new files with (new)).`);
      }
    }
    for (const f of files.filter((x) => /^migrations\/\d+/.test(x.path))) {
      const n = Number(/^migrations\/(\d+)/.exec(f.path)[1]);
      if (migrationOwners.has(n) && migrationOwners.get(n) !== s.id) err(s.id, `Migration number ${n} is also used by ${migrationOwners.get(n)}.`);
      migrationOwners.set(n, s.id);
      if (f.isNew && maxMigration >= 0 && n <= maxMigration) err(s.id, `New migration ${n} must be numbered after the latest existing one (${maxMigration}).`);
    }
    const labels = (s.labels || []).map(String);
    if (!labels.some((l) => /^priority:P[0-3]$/i.test(l)) && !/\[P[0-3]\]/.test(String(s.title || ""))) warn(s.id, "No priority label (priority:P0–P3).");
    if (readiness) {
      const r = readiness({ title: s.title, body, labels });
      if (r && r.ready === false) err(s.id, `Not ready for an agent: ${(r.reasons || []).join("; ") || "missing details"}.`);
    }
  }

  // Subtasks that can run in parallel must not edit the same files.
  for (let i = 0; i < subtasks.length; i++) {
    for (let j = i + 1; j < subtasks.length; j++) {
      const a = subtasks[i];
      const b = subtasks[j];
      if (closure.get(a.id)?.has(b.id) || closure.get(b.id)?.has(a.id)) continue;
      const shared = (filesById.get(a.id) || []).filter((f) => (filesById.get(b.id) || []).includes(f));
      if (shared.length > 0) warn(b.id, `Runs in parallel with ${a.id} but both edit ${shared.slice(0, 3).join(", ")}; add a dependency or split differently.`);
    }
  }
  return { errors, warnings, waves: planWaves(subtasks) };
}
