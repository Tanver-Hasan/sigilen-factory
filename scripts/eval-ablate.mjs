#!/usr/bin/env node
// Ablation (after Uber's "less is sometimes more"): replay the same issues with parts of the factory's context
// removed, and compare. Extra prompt text can make results worse as models improve.
// The full configuration is replayed twice: the difference between those identical runs is the noise band, and a
// variant only counts as better or worse when it differs from the baseline by more than that.
//   npm run eval:ablate                 (add --include-candidates to replay blocked runs too)
import { execFileSync } from "node:child_process";
import { summarizeAblation } from "../src/ablation.mjs";

const extra = process.argv.slice(2);
const variants = [
  { name: "full configuration", env: {}, baseline: true },
  { name: "full configuration (identical second run)", env: {}, baseline: true, repeat: true },
  { name: "without lessons", env: { FACTORY_DISABLE_LESSONS: "true" } },
  { name: "without project rules", env: { FACTORY_DISABLE_PROJECT_RULES: "true" } },
  { name: "without task brief", env: { FACTORY_TASK_BRIEF: "false" } },
  { name: "without project map", env: { FACTORY_PROJECT_KNOWLEDGE: "false" } },
  { name: "without past work and dependents", env: { FACTORY_PAST_WORK: "false" } },
];
const results = [];
for (const v of variants) {
  console.log(`ablate: ${v.name}`);
  let out = "";
  try {
    out = execFileSync(process.execPath, ["scripts/eval-replay.mjs", "--json", ...extra], { env: { ...process.env, ...v.env }, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  } catch (err) {
    out = String(err.stdout || "");
  }
  const m = /"successRate"\s*:\s*([\d.]+)/.exec(out);
  results.push({ variant: v.name, successRate: m ? Number(m[1]) : null, baseline: Boolean(v.baseline), repeat: Boolean(v.repeat) });
}
const summary = summarizeAblation(results);
console.log(`baseline success rate: ${summary.baseline ?? "n/a"}   noise band (two identical runs): ±${summary.noise ?? "n/a"}`);
console.table(summary.rows);
