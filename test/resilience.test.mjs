import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isTransientGithubError, withRetry } from "../src/resilience.mjs";
import { StateStore } from "../src/state.mjs";

test("withRetry retries transient GitHub failures with backoff and honours rate-limit waits", async () => {
  const delays = [];
  let calls = 0;
  const value = await withRetry(
    async () => {
      calls += 1;
      if (calls === 1) throw new Error("gh: HTTP 502 Bad Gateway");
      if (calls === 2) throw new Error("You have exceeded a secondary rate limit");
      return "ok";
    },
    { sleep: async (ms) => delays.push(ms) }
  );
  assert.equal(value, "ok");
  assert.equal(calls, 3);
  assert.ok(delays[1] >= 60_000, "rate limits wait at least a minute");
});

test("withRetry does not retry permanent errors and gives up after the attempt budget", async () => {
  let calls = 0;
  await assert.rejects(withRetry(async () => { calls += 1; throw new Error("HTTP 404: Not Found"); }, { sleep: async () => {} }), /404/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(withRetry(async () => { calls += 1; throw new Error("ETIMEDOUT"); }, { attempts: 3, sleep: async () => {} }), /ETIMEDOUT/);
  assert.equal(calls, 3);
  assert.equal(isTransientGithubError("HTTP 401: Bad credentials"), false);
});

test("an unreadable legacy state file is preserved instead of being lost during the SQLite import", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-state-corrupt-"));
  const file = path.join(dir, "state.json");
  fs.writeFileSync(file, "{ truncated");
  const store = new StateStore(file);
  store.upsertItem("o/r", 1, { stage: "implementing" });
  const backups = fs.readdirSync(dir).filter((f) => f.startsWith("state.json.corrupt-"));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), "utf8"), "{ truncated");
  store.close();
  assert.equal(new StateStore(file).getItem("o/r", 1).stage, "implementing");
  fs.rmSync(dir, { recursive: true, force: true });
});
