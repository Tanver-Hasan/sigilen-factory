#!/usr/bin/env node
// Benchmark each implementer CLI on the same replay set (after Uber's benchmark-driven model selection: build the
// benchmark from real work, run every model on it, move to the best result for the cost, and re-run regularly).
//   npm run eval:benchmark -- --drivers claude,cursor,antigravity [--include-candidates]
// Writes evals/benchmark-results.json; the recommendation is the highest success rate, then the fastest.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : null;
};
const drivers = String(arg("--drivers") || "claude,cursor,antigravity").split(",").map((d) => d.trim()).filter(Boolean);
const extra = process.argv.includes("--include-candidates") ? ["--include-candidates"] : [];
const results = [];
for (const driver of drivers) {
  console.log(`benchmark: ${driver}`);
  let out = "";
  try {
    // Same driver as its own failover: the run stays on this CLI.
    out = execFileSync(process.execPath, ["scripts/eval-replay.mjs", "--json", ...extra], { env: { ...process.env, FACTORY_IMPLEMENTER_DRIVER: driver, FACTORY_IMPLEMENTER_FAILOVER: driver }, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  } catch (err) {
    out = String(err.stdout || "");
  }
  const line = out.split("\n").find((l) => l.startsWith("{") && l.includes('"successRate"'));
  const s = line ? JSON.parse(line) : null;
  results.push({ driver, successRate: s?.successRate ?? null, avgMinutes: s?.avgMinutes ?? null, avgFixRetries: s?.avgFixRetries ?? null, issues: s?.issues ?? 0 });
}
const ranked = results.filter((r) => r.successRate !== null).sort((a, b) => b.successRate - a.successRate || (a.avgMinutes ?? 1e9) - (b.avgMinutes ?? 1e9));
const report = { at: new Date().toISOString(), role: "implementer", results, recommended: ranked[0]?.driver || null };
fs.mkdirSync(path.resolve("evals"), { recursive: true });
fs.writeFileSync(path.resolve("evals/benchmark-results.json"), JSON.stringify(report, null, 2));
console.table(results);
console.log(report.recommended ? `benchmark: recommended implementer: ${report.recommended}` : "benchmark: no successful runs to compare");
