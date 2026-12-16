import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { classifyFailure, invokeAgent } from "../src/drivers/index.mjs";
import { appJwt, mintInstallationToken } from "../src/github-app.mjs";
import { FACTORY_MARKER, isFactoryComment } from "../src/github.mjs";
import { StateStore } from "../src/state.mjs";

test("bot identity: the app JWT is signed with the app key, and installation tokens are minted with it", async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  const jwt = appJwt("12345", pem, 1_800_000_000);
  const [head, body, sig] = jwt.split(".");
  assert.equal(JSON.parse(Buffer.from(body, "base64url").toString()).iss, "12345");
  assert.equal(crypto.createVerify("RSA-SHA256").update(`${head}.${body}`).verify(publicKey, Buffer.from(sig, "base64url")), true);
  let seen = null;
  const t = await mintInstallationToken({ appId: "12345", privateKey: pem, installationId: "99", fetchImpl: async (url, init) => ((seen = { url, auth: init.headers.authorization }), { ok: true, json: async () => ({ token: "ghs_x", expires_at: "2026-11-29T00:00:00Z" }) }) });
  assert.equal(t.token, "ghs_x");
  assert.match(seen.url, /\/app\/installations\/99\/access_tokens$/);
  assert.match(seen.auth, /^Bearer /);
});

test("factory comments are told apart from the owner's by a hidden marker or a bot author", () => {
  assert.equal(isFactoryComment({ body: `### Factory Blocked\n\n${FACTORY_MARKER}`, author: "Tanver-Hasan" }), true);
  assert.equal(isFactoryComment({ body: "Not approved to implement.", author: "sigilen-factory[bot]" }), true);
  assert.equal(isFactoryComment({ body: "## Architecture decision (owner)\n\nApproved.", author: "Tanver-Hasan" }), false);
});

test("failures are classified from structured signals first, text only as a fallback", () => {
  assert.deepEqual(classifyFailure({ code: 1 }, { apiError: { status: 429 } }), { kind: "rate_limit", structured: true });
  assert.deepEqual(classifyFailure({ code: 1 }, { lastApiRetry: { error: "overloaded", status: 529 } }), { kind: "overloaded", structured: true });
  assert.deepEqual(classifyFailure({ code: 1 }, { apiError: { code: "credits_required" } }), { kind: "credits", structured: true });
  assert.deepEqual(classifyFailure({ code: 1, stderr: "Error: You've hit your usage limit" }), { kind: "rate_limit", structured: true }, "the CLI's own error output is definite");
  assert.deepEqual(classifyFailure({ code: 1, stdout: "You've hit your usage limit" }), { kind: "rate_limit", structured: false }, "plain stdout alone needs a second strike");
  assert.deepEqual(classifyFailure({ code: 1, stderr: "prompt is too long: maximum context length" }), { kind: "context_window", structured: true });
  assert.deepEqual(classifyFailure({ code: 1, stderr: "TypeError: boom" }), { kind: "agent_error", structured: false });
});

test("circuit breaker: an ambiguous limit pauses only on the second strike; overload pauses briefly", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-cb-"));
  const state = new StateStore(path.join(dir, "state.json"));
  try {
    const config = loadConfig();
    config.runtime.verifierDriver = "cursor";
    config.runtime.verifierFailover = "";
    const run = (out) => invokeAgent({ config, state, role: "verifier", readOnly: true, prompt: "x", worktreePath: dir, baseRepoPath: dir, sandboxRunner: async () => ({ code: 1, ...out }) });
    await run({ stdout: "You've hit your usage limit" });
    assert.equal(state.isDriverCoolingDown("cursor"), false, "first ambiguous strike: no pause");
    await run({ stdout: "You've hit your usage limit" });
    assert.equal(state.isDriverCoolingDown("cursor"), true, "second strike within 10 minutes: paused");
    state.clearDriverCooldowns(["cursor"]);
    await run({ stderr: "API Error: 529 overloaded_error" });
    const minutes = state.getDriverCooldownRemainingMs("cursor") / 60_000;
    assert.ok(minutes > 0 && minutes <= 30, `overload pauses briefly (${minutes.toFixed(1)} min)`);
    assert.notEqual(state.data.driverHealth?.cursor?.status, "rate_limited", "overload is not a rate limit");
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the event log keeps every stage change and factory action, and survives a restart", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-ev-"));
  try {
    let state = new StateStore(path.join(dir, "state.json"));
    state.upsertItem("o/r", 7, { stage: "implementing" });
    state.upsertItem("o/r", 7, { stage: "blocked", reason: "Gate A failed (lint)" });
    state.upsertItem("o/r", 7, { fixRetries: 1 });
    state.recordEvent("o/r", 7, "labels", { add: ["factory:blocked"] });
    state.close();
    state = new StateStore(path.join(dir, "state.json"));
    const events = state.listEvents("o/r", 7);
    assert.deepEqual(events.map((e) => e.type), ["stage", "stage", "labels"]);
    assert.deepEqual(events[1].data, { from: "implementing", to: "blocked", reason: "Gate A failed (lint)" });
    state.pruneEvents(0);
    assert.equal(state.listEvents("o/r", 7).length, 0);
    state.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bot identity: works from the Client ID alone, finding the installation for the repo", async () => {
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  const urls = [];
  const fetchImpl = async (url) => (urls.push(url), url.endsWith("/installation") ? { ok: true, json: async () => ({ id: 777 }) } : { ok: true, json: async () => ({ token: "ghs_y", expires_at: "x" }) });
  const t = await mintInstallationToken({ appId: "Iv23liy09xp0OTGA5Fyu", privateKey: pem, installationId: "", repo: "Tanver-Hasan/sigilen", fetchImpl });
  assert.equal(t.token, "ghs_y");
  assert.deepEqual(urls, ["https://api.github.com/repos/Tanver-Hasan/sigilen/installation", "https://api.github.com/app/installations/777/access_tokens"]);
  const jwt = appJwt("Iv23liy09xp0OTGA5Fyu", pem);
  assert.equal(JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString()).iss, "Iv23liy09xp0OTGA5Fyu");
});
