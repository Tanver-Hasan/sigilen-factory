import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { backupState, cliVersions, freeDiskGb, latestBackupDir, uploadBackup, validateRepoConfig, verifyBackup } from "../src/ops.mjs";
import { isOn, setSwitch } from "../src/switches.mjs";

test("backups: the latest backup passes the restore check, a damaged one does not, and it is copied off the machine", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-bk-"));
  try {
    const db = new DatabaseSync(path.join(dir, "state.db"));
    db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (1);");
    db.close();
    fs.writeFileSync(path.join(dir, "lessons.json"), '{"a":1}');
    backupState(dir, { today: "2026-11-28" });
    const latest = latestBackupDir(dir);
    assert.match(latest, /2026-11-28$/);
    assert.deepEqual(verifyBackup(latest), { ok: true, problems: [] });
    fs.writeFileSync(path.join(latest, "lessons.json"), "{broken");
    assert.equal(verifyBackup(latest).ok, false);
    const calls = [];
    const up = await uploadBackup({
      dir: latest,
      repo: "o/backups",
      run: async (cmd, args) => (calls.push(args.join(" ")), args.includes("--jq") ? { code: 1, stdout: "" } : { code: 0, stdout: "" }),
    });
    assert.deepEqual(up.uploaded.sort(), ["lessons.json", "state.db"]);
    assert.ok(calls.some((c) => c.startsWith("api -X PUT repos/o/backups/contents/backups/2026-11-28/state.db --input ")), "uploaded through a request file");
    assert.equal(typeof freeDiskGb(dir), "number");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("settings are checked at start-up, and CLI versions are read from the self-test", () => {
  assert.deepEqual(validateRepoConfig({ owner: "o", name: "r", requiredCiChecks: ["Verify"], postDeploy: { probes: [{ name: "token", url: "https://x/token", requests: 20 }] } }), []);
  const problems = validateRepoConfig({ owner: "o", name: "r", generatedFiles: [{ path: "a" }], parking: { labels: "sdk" }, postDeploy: { probes: [{ name: "bad", url: "/token" }] } });
  assert.equal(problems.length, 3, problems.join(" | "));
  assert.deepEqual(
    cliVersions({ checks: [{ name: "cli:claude", ok: true, detail: "2.1.0 (Claude Code)" }, { name: "worker-image", ok: true, detail: "agent 2025.11.20; agy 1.4.0" }, { name: "cli:devin", ok: false, detail: "missing" }] }),
    { claude: "2.1.0 (Claude Code)", agent: "2025.11.20", agy: "1.4.0" }
  );
});

test("runtime switches turn risky features off without a rebuild", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-sw-"));
  try {
    const stateFile = path.join(dir, "state.json");
    assert.equal(isOn(stateFile, "triage"), true, "on by default");
    setSwitch(stateFile, "triage", false);
    assert.equal(isOn(stateFile, "triage"), false);
    assert.throws(() => setSwitch(stateFile, "nope", true), /Unknown switch/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
