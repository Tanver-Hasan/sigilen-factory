// Papercuts (after Uber's agent-skill work): when an agent hits a problem with the factory itself (a missing tool, a
// wrong instruction, a broken command, a flaky setup step), it reports it in its final JSON. Reports are grouped by
// fingerprint so recurring factory problems surface in Needs you instead of silently costing runs.
import fs from "node:fs";
import path from "node:path";

const KINDS = new Set(["missing_tool", "wrong_instruction", "broken_command", "flaky_setup", "other"]);
const fileFor = (stateFile) => path.join(path.dirname(stateFile), "papercuts.json");

/** Papercuts from an agent's parsed final JSON (at most 5, trimmed). */
export function extractPapercuts(json) {
  const list = Array.isArray(json?.papercuts) ? json.papercuts : [];
  return list
    .filter((p) => p && String(p.detail || "").trim())
    .slice(0, 5)
    .map((p) => ({
      kind: KINDS.has(String(p.kind)) ? String(p.kind) : "other",
      detail: String(p.detail).replace(/\s+/g, " ").trim().slice(0, 400),
      suggestion: String(p.suggestion || "").replace(/\s+/g, " ").trim().slice(0, 300),
    }));
}

function fingerprint(p) {
  return `${p.kind}:${p.detail.toLowerCase().replace(/[0-9a-f]{7,}/g, "#").replace(/\d+/g, "#").replace(/[^a-z#/._ -]/g, "").slice(0, 120)}`;
}

function read(stateFile) {
  try {
    return JSON.parse(fs.readFileSync(fileFor(stateFile), "utf8"));
  } catch {
    return { groups: {} };
  }
}

export function recordPapercuts(stateFile, { repo = "", issue = null, role = "", driver = "", papercuts = [] }) {
  if (!stateFile || papercuts.length === 0) return 0;
  const data = read(stateFile);
  const now = new Date().toISOString();
  for (const p of papercuts) {
    const id = fingerprint(p);
    const g = (data.groups[id] ||= { id, kind: p.kind, detail: p.detail, suggestion: p.suggestion, count: 0, firstSeen: now, issues: [], roles: [], drivers: [], status: "open" });
    g.count += 1;
    g.lastSeen = now;
    g.detail = p.detail;
    if (p.suggestion) g.suggestion = p.suggestion;
    if (issue !== null && !g.issues.includes(issue)) g.issues = [...g.issues, issue].slice(-20);
    if (role && !g.roles.includes(role)) g.roles.push(role);
    if (driver && !g.drivers.includes(driver)) g.drivers.push(driver);
    if (g.status === "resolved") g.status = "open"; // it came back
    g.repo = repo || g.repo || "";
  }
  fs.mkdirSync(path.dirname(fileFor(stateFile)), { recursive: true });
  fs.writeFileSync(fileFor(stateFile), JSON.stringify(data, null, 2));
  return papercuts.length;
}

export function listPapercuts(stateFile, { status = null } = {}) {
  return Object.values(read(stateFile).groups)
    .filter((g) => !status || g.status === status)
    .sort((a, b) => b.count - a.count || String(b.lastSeen).localeCompare(String(a.lastSeen)));
}

export function resolvePapercut(stateFile, id) {
  const data = read(stateFile);
  if (!data.groups[id]) return false;
  data.groups[id].status = "resolved";
  data.groups[id].resolvedAt = new Date().toISOString();
  fs.writeFileSync(fileFor(stateFile), JSON.stringify(data, null, 2));
  return true;
}
