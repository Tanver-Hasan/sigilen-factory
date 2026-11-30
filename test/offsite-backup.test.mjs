import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { decryptBuffer, encryptBuffer, offsiteStatus, recordUpload, restoreDrill } from "../src/offsite-backup.mjs";
import { offsiteBackupWarnings } from "../src/ops.mjs";

test("off-machine backups: encrypted before upload, and a restore drill that decrypts and integrity-checks them", async () => {
  const blob = encryptBuffer(Buffer.from("state"), "pass");
  assert.equal(decryptBuffer(blob, "pass").toString(), "state");
  assert.throws(() => decryptBuffer(blob, "wrong"), "a wrong key cannot read it");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-offsite-"));
  try {
    const dbFile = path.join(dir, "state.db");
    const db = new DatabaseSync(dbFile);
    db.exec("CREATE TABLE items (id INTEGER); INSERT INTO items VALUES (1);");
    db.close();
    // Stand-in for the backup repo: the blob API returns base64 of the encrypted bytes.
    const remote = { "state.db.enc": encryptBuffer(fs.readFileSync(dbFile), "pass") };
    const run = async (cmd, args) => {
      const target = args[1];
      if (target.includes("/contents/")) return { code: 0, stdout: `${path.basename(target)}-sha\n` };
      const name = path.basename(target).replace(/-sha$/, "");
      return { code: 0, stdout: remote[name].toString("base64") };
    };
    recordUpload(dir, { day: "2026-11-30", uploaded: ["state.db.enc"], skipped: [], encrypted: true });
    const drill = await restoreDrill({ stateDir: dir, repo: "o/backups", passphrase: "pass", run });
    assert.deepEqual([drill.ok, drill.problems], [true, []]);
    assert.equal(offsiteStatus(dir).lastDrill.ok, true);
    const bad = await restoreDrill({ stateDir: dir, repo: "o/backups", passphrase: "wrong", run });
    assert.equal(bad.ok, false);
    assert.match(bad.problems[0], /cannot decrypt/);
    assert.match(offsiteBackupWarnings({ env: {}, stateDir: dir })[0], /No off-machine backup/);
    assert.match(offsiteBackupWarnings({ env: { FACTORY_BACKUP_REPO: "o/b" }, stateDir: dir }).join(" "), /unencrypted[\s\S]*restore drill failed/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
