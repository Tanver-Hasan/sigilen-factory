#!/usr/bin/env node
// Gate A Semgrep report: keeps only findings on lines the change added or modified, prints them as
// "path:line rule [SEVERITY] message", and exits 1 when any remain. Runs inside the worker, so it is
// self-contained (embedded into the Gate A script by src/gates.mjs).
"use strict";
const fs = require("fs");

/** Lines added or changed per file, from `git diff -U0` output. */
function changedLines(diffText) {
  const byFile = new Map();
  let file = null;
  for (const line of String(diffText || "").split("\n")) {
    if (line.startsWith("+++ ")) {
      file = line.startsWith("+++ b/") ? line.slice(6) : null;
      if (file && !byFile.has(file)) byFile.set(file, new Set());
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && file) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      for (let n = start; n < start + count; n++) byFile.get(file).add(n);
    }
  }
  return byFile;
}

/** Findings the change introduced: in a new file, or touching an added/changed line. */
function newFindings(results, diffText, newFilesText) {
  const lines = changedLines(diffText);
  const newFiles = new Set(String(newFilesText || "").split("\n").map((s) => s.trim()).filter(Boolean));
  return (results || []).filter((f) => {
    if (newFiles.has(f.path)) return true;
    const changed = lines.get(f.path);
    if (!changed) return false;
    for (let n = f.start.line; n <= (f.end?.line || f.start.line); n++) if (changed.has(n)) return true;
    return false;
  });
}

function main([outPath, diffPath, newPath]) {
  const read = (p) => (p && fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "");
  const report = JSON.parse(read(outPath) || "{}");
  const all = report.results || [];
  const found = diffPath ? newFindings(all, read(diffPath), read(newPath)) : all;
  for (const f of found) {
    console.log(`${f.path}:${f.start.line} ${String(f.check_id).split(".").pop()} [${f.extra?.severity}] ${f.extra?.message}`);
  }
  const existing = all.length - found.length;
  if (existing > 0) console.log(`(${existing} existing finding(s) in lines this change did not touch are not blocking)`);
  if (found.length > 0) {
    console.log(`\n${found.length} rule finding(s). Fix each one. If a finding is wrong, add a // nosemgrep: <rule-id> comment on that line saying why.`);
    process.exit(1);
  }
  console.log("semgrep: no new rule findings");
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { changedLines, newFindings };
