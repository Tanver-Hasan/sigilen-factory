#!/usr/bin/env node
// Ablation (after Uber's "less is sometimes more"): replay the same issues with and without the injected lessons and
// project rules, and compare. Extra prompt text can make results worse as models improve.
//   npm run eval:ablate                 (add --include-candidates to replay blocked runs too)
import { execFileSync } from "node:child_process";

const extra = process.argv.slice(2);
const variants = [
  { name: "full prompt", env: {} },
  { name: "without lessons", env: { FACTORY_DISABLE_LESSONS: "true" } },
  { name: "without project rules", env: { FACTORY_DISABLE_PROJECT_RULES: "true" } },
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
  results.push({ variant: v.name, successRate: m ? Number(m[1]) : null });
}
console.table(results);
