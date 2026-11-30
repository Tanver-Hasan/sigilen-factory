// Off-machine backups that are encrypted and proven restorable (after Google SRE and AWS Well-Architected: a backup
// only counts once a restore from it has been tested). Backups already go to a private GitHub repo
// (FACTORY_BACKUP_REPO); with FACTORY_BACKUP_KEY set each file is encrypted first (AES-256-GCM, key derived with
// scrypt) and stored as <file>.enc. A weekly restore drill downloads the newest day, decrypts it into a temporary
// folder and runs the same integrity check as the local backups. Keep FACTORY_BACKUP_KEY somewhere off this machine
// (a password manager): without it the backups cannot be read.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCmd } from "./exec.mjs";
import { verifyBackup } from "./ops.mjs";

const MAGIC = Buffer.from("VFB1");

export function encryptBuffer(plain, passphrase) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(String(passphrase), salt, 32);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), body]);
}

export function decryptBuffer(blob, passphrase) {
  const buf = Buffer.from(blob);
  if (!buf.subarray(0, 4).equals(MAGIC)) throw new Error("not a factory backup file");
  const salt = buf.subarray(4, 20);
  const iv = buf.subarray(20, 32);
  const tag = buf.subarray(32, 48);
  const key = crypto.scryptSync(String(passphrase), salt, 32);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(buf.subarray(48)), decipher.final()]);
}

const statusFile = (stateDir) => path.join(stateDir, "offsite-backup.json");
export function offsiteStatus(stateDir) {
  try {
    return JSON.parse(fs.readFileSync(statusFile(stateDir), "utf8"));
  } catch {
    return {};
  }
}
function saveStatus(stateDir, patch) {
  fs.writeFileSync(statusFile(stateDir), JSON.stringify({ ...offsiteStatus(stateDir), ...patch }, null, 2));
}
/** @param {string} stateDir @param {{ day: string, uploaded?: string[], skipped?: string[], encrypted?: boolean }} info */
export function recordUpload(stateDir, { day, uploaded = [], skipped = [], encrypted }) {
  saveStatus(stateDir, { lastUpload: { at: new Date().toISOString(), day, uploaded, skipped, encrypted: Boolean(encrypted) } });
}

/**
 * Restore drill: download the newest uploaded day from the backup repo, decrypt, and verify every database opens and
 * passes PRAGMA integrity_check. Records { ok, problems, at } for the self-test.
 */
/** @param {{ stateDir: string, repo?: string, passphrase?: string, run?: Function }} opts */
export async function restoreDrill({ stateDir, repo = process.env.FACTORY_BACKUP_REPO, passphrase = process.env.FACTORY_BACKUP_KEY, run = runCmd }) {
  const last = offsiteStatus(stateDir).lastUpload;
  if (!repo || !last?.day || !(last.uploaded || []).length) return record(stateDir, { ok: false, problems: ["no off-machine backup uploaded yet"] });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-drill-"));
  const problems = [];
  try {
    for (const name of last.uploaded) {
      // Binary-safe download of any size: the file's blob sha, then the blob as base64 (the contents API leaves out
      // the content of files over 1 MB, and raw output would be decoded as text).
      const meta = await run("gh", ["api", `repos/${repo}/contents/backups/${last.day}/${name}`, "--jq", ".sha"], { timeoutMs: 60_000 });
      const sha = String(meta.stdout || "").trim();
      const blob = meta.code === 0 && sha ? await run("gh", ["api", `repos/${repo}/git/blobs/${sha}`, "--jq", ".content"], { timeoutMs: 300_000 }) : { code: 1, stdout: "" };
      if (blob.code !== 0) {
        problems.push(`${name}: download failed`);
        continue;
      }
      let bytes = Buffer.from(String(blob.stdout || "").replace(/\s+/g, ""), "base64");
      const plainName = name.replace(/\.enc$/, "");
      if (name.endsWith(".enc")) {
        try {
          bytes = decryptBuffer(bytes, passphrase);
        } catch (err) {
          problems.push(`${name}: cannot decrypt (${err instanceof Error ? err.message : err})`);
          continue;
        }
      }
      fs.writeFileSync(path.join(tmp, plainName), bytes);
    }
    const verified = verifyBackup(tmp);
    return record(stateDir, { ok: problems.length === 0 && verified.ok, problems: [...problems, ...verified.problems], day: last.day });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
function record(stateDir, result) {
  const drill = { at: new Date().toISOString(), ...result };
  saveStatus(stateDir, { lastDrill: drill });
  return drill;
}
