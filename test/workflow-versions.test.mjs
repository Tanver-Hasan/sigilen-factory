import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { workflowFingerprints } from "../scripts/workflow-fingerprints.mjs";

test("released durable workflows keep their structure (running runs replay against it)", () => {
  const recorded = JSON.parse(fs.readFileSync(new URL("../workflows/versions.json", import.meta.url), "utf8"));
  const current = workflowFingerprints();
  for (const [file, rec] of Object.entries(recorded)) {
    assert.ok(current[file], `${file} was removed: keep a released workflow until its runs have drained`);
    assert.equal(
      current[file].fingerprint,
      rec.fingerprint,
      `${file} changed structure (${rec.structure} -> ${current[file].structure}). Add a new workflow (e.g. a V2 name) instead, keep the old one until its runs drain, then run: node scripts/workflow-fingerprints.mjs --write`
    );
  }
});
