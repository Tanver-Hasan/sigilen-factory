// Structure of each released durable workflow: its workflow functions and steps, in order. A run replays against this
// structure, so changing it under running runs breaks them. Change it only by adding a new workflow (e.g. fooV2), keep
// the old one until its runs drain, then record the new fingerprints: node scripts/workflow-fingerprints.mjs --write
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const dir = new URL("../workflows/", import.meta.url);
export function workflowFingerprints() {
  const out = {};
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".ts")).sort()) {
    const src = fs.readFileSync(new URL(file, dir), "utf8");
    const parts = [];
    for (const m of src.matchAll(/(export\s+)?async function (\w+)\([^)]*\)[^{]*\{\s*\n\s*"use (workflow|step)";/g)) parts.push(`${m[3]}:${m[2]}`);
    out[file] = { structure: parts.join(" "), fingerprint: crypto.createHash("sha1").update(parts.join(" ")).digest("hex").slice(0, 12) };
  }
  return out;
}
if (process.argv.includes("--write")) {
  fs.writeFileSync(new URL("versions.json", dir), JSON.stringify(workflowFingerprints(), null, 2) + "\n");
  console.log("workflows/versions.json updated");
}
