import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Write a file so that a crash, a kill or a power cut never leaves it half-written: the content goes to a temporary
 * file in the same directory, is flushed to disk, and then replaces the target in one rename. Readers see either the
 * old file or the new one.
 * @param {string} file
 * @param {string | Uint8Array} content
 * @param {{ mode?: number }} [options]
 */
export function writeFileAtomic(file, content, { mode = 0o644 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, "w", mode);
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== null) fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** @param {string} file @param {unknown} data */
export function writeJsonAtomic(file, data) {
  writeFileAtomic(file, `${JSON.stringify(data, null, 2)}\n`);
}

/**
 * Read a JSON state file. A missing file gives `fallback`. An unreadable one is kept as `<file>.corrupt-<time>` (so
 * the next save does not silently destroy it) and also gives `fallback`.
 * @template T
 * @param {string} file
 * @param {T} fallback
 * @returns {T}
 */
export function readJsonFile(file, fallback) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return fallback;
  }
  try {
    return JSON.parse(raw);
  } catch {
    try {
      fs.copyFileSync(file, `${file}.corrupt-${Date.now()}`);
    } catch {
      // best effort
    }
    return fallback;
  }
}
