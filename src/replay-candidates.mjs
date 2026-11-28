// Blocked runs become regression cases (after Uber's practice of turning rejected agent work into eval cases): each
// code-caused block is recorded with what the agent tried, so prompt, model and skill changes can be replayed on real
// failures (`npm run eval:replay -- --include-candidates`).
import fs from "node:fs";
import path from "node:path";

const fileFor = (stateFile) => path.join(path.dirname(stateFile), "replay-candidates.json");

/** What an agent tried, from its saved output: tool calls, the most repeated command, error lines. */
export function summarizeTrajectory(text = "") {
  const lines = String(text).split("\n");
  const commands = lines.map((l) => (l.match(/(?:^\$ |"command"\s*:\s*")([^"\n]{3,160})/) || [])[1]).filter(Boolean);
  const counts = new Map();
  for (const c of commands) counts.set(c, (counts.get(c) || 0) + 1);
  const [topCommand, topCount] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] || [null, 0];
  return {
    lines: lines.length,
    toolCalls: (String(text).match(/"type"\s*:\s*"tool_use"|"tool_call"|^\$ /gm) || []).length,
    mostRepeated: topCount > 1 ? { command: topCommand, times: topCount } : null,
    errorLines: lines.filter((l) => /\b(error|failed|exception|assertionerror|not found)\b/i.test(l)).length,
  };
}

export function recordReplayCandidate(stateFile, candidate) {
  if (!stateFile || !candidate?.issue) return;
  const file = fileFor(stateFile);
  let data = { candidates: [] };
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  data.candidates = [{ ...candidate, at: new Date().toISOString() }, ...data.candidates.filter((c) => !(c.repo === candidate.repo && c.issue === candidate.issue))].slice(0, 200);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

export function listReplayCandidates(stateFile, { repo = null } = {}) {
  try {
    const data = JSON.parse(fs.readFileSync(fileFor(stateFile), "utf8"));
    return (data.candidates || []).filter((c) => !repo || c.repo === repo);
  } catch {
    return [];
  }
}
