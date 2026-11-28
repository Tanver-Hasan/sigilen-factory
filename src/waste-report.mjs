// Waste report from saved agent output (after Uber's session analysis, which flags waste patterns with their cost and
// a fix). Reads <logDir>/agents/<issue>/*.log (the tail of every agent run) and flags: loops, full test-suite runs,
// reading generated trees, huge outputs pulled into the context, and error storms. Recurring patterns become
// papercuts so they surface in Needs you.
import fs from "node:fs";
import path from "node:path";
import { getLogDirectory } from "./logger.mjs";
import { recordPapercuts } from "./papercuts.mjs";
import { summarizeTrajectory } from "./replay-candidates.mjs";

export const WASTE_PATTERNS = {
  loop: { fix: "The same command ran again and again. The loop guard stops it and the issue moves to another CLI; if one CLI keeps looping, demote it or tighten the station skill." },
  full_test_suite: { fix: "An agent ran the whole workspace's tests. Repo rules ask for targeted tests (`pnpm --filter <pkg> exec vp test <file>`); point the station skill at them." },
  generated_files: { fix: "An agent read generated trees (bundles, dist, generated docs). Tell agents to skip them (AGENTS.md lists them) or add them to the ignore list." },
  huge_output: { fix: "A command printed a very large output into the context. Pipe long outputs through tail or grep in the skill's commands." },
  error_storm: { fix: "Many errors in one run: the environment may be broken (a missing tool, a failed install). Check the papercuts and the worker image." },
};

/** The waste patterns in one agent run's saved output. */
export function detectWaste(text = "", { stopDetail = "" } = {}) {
  const found = [];
  const t = summarizeTrajectory(text);
  if ((t.mostRepeated?.times || 0) >= 4 || /repeat|loop/i.test(stopDetail)) found.push("loop");
  if (/(?:^|[\s"'`$])(?:pnpm(?: -r)? test|pnpm run test|npm test|vp test)\s*(?:["'`\n]|$)/m.test(text)) found.push("full_test_suite");
  if (/(?:cat|sed|head|read|open)\S*\s[^\n]*(?:emit\.bundle\.mjs|\/dist\/|content\/docs\/)/i.test(text)) found.push("generated_files");
  if (/=== stdout \(tail\) ===\n[\s\S]{190000,}/.test(text)) found.push("huge_output");
  if (t.errorLines >= 30) found.push("error_storm");
  return found;
}

/** Scans saved agent output from the last `days` days. */
export function wasteReport({ days = 7, logDir = getLogDirectory() } = {}) {
  const root = logDir ? path.join(logDir, "agents") : null;
  const cutoff = Date.now() - days * 86_400_000;
  const patterns = {};
  let runs = 0;
  if (root && fs.existsSync(root)) {
    for (const issue of fs.readdirSync(root)) {
      const dir = path.join(root, issue);
      let files = [];
      try {
        files = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const f of files) {
        const file = path.join(dir, f);
        try {
          if (fs.statSync(file).mtimeMs < cutoff) continue;
        } catch {
          continue;
        }
        runs += 1;
        const text = fs.readFileSync(file, "utf8");
        const stopDetail = (/^exit: [^\n]*· stopped: ([^\n]*)/.exec(text) || [])[1] || "";
        const [, role = "agent", driver = "cli"] = /^[^-]+(?:-[^-]+)*?-(implementer|fixer|verifier|planner|agent)-([a-z0-9]+)\.log$/i.exec(f) || [];
        for (const p of detectWaste(text, { stopDetail })) {
          const entry = (patterns[p] ||= { pattern: p, count: 0, issues: [], drivers: {}, fix: WASTE_PATTERNS[p].fix });
          entry.count += 1;
          if (!entry.issues.includes(Number(issue))) entry.issues.push(Number(issue));
          entry.drivers[driver] = (entry.drivers[driver] || 0) + 1;
          entry.lastRole = role;
        }
      }
    }
  }
  return { days, runs, patterns: Object.values(patterns).sort((a, b) => b.count - a.count) };
}

/** Recurring waste (3+ runs in the window) becomes a papercut, so it shows in Needs you with its fix. */
export function recordWastePapercuts(stateFile, report, { minCount = 3 } = {}) {
  let recorded = 0;
  for (const p of report.patterns.filter((x) => x.count >= minCount)) {
    recorded += recordPapercuts(stateFile, {
      role: "factory",
      driver: Object.keys(p.drivers).join(","),
      papercuts: [{ kind: p.pattern === "error_storm" ? "flaky_setup" : "other", detail: `waste: ${p.pattern.replaceAll("_", " ")} in ${p.count} agent runs (issues ${p.issues.slice(0, 5).map((n) => `#${n}`).join(", ")})`, suggestion: p.fix }],
    });
  }
  return recorded;
}
