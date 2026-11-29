import assert from "node:assert/strict";
import test from "node:test";
import { laterQuotaReset, parseQuotaReset, quotaCooldownUntil } from "../src/drivers/quota-reset.mjs";

const now = Date.parse("2026-11-26T22:00:00.000Z");

test("Claude weekly limit uses the stated UTC reset", () => {
  const text = "You've hit your weekly limit · resets Nov 28, 4pm (UTC)";
  assert.equal(new Date(parseQuotaReset(text, now)).toISOString(), "2026-11-28T16:00:00.000Z");
});

test("a named local time converts to UTC", () => {
  const text = "usage limit resets Nov 28, 4pm (America/Los_Angeles)";
  assert.equal(new Date(parseQuotaReset(text, now)).toISOString(), "2026-11-29T00:00:00.000Z");
});

test("an ISO reset and a short retry keep the later renewal", () => {
  const text = "individual quota exceeded. try again in 20 minutes. resets 2026-11-27T18:00:00Z";
  assert.equal(new Date(parseQuotaReset(text, now)).toISOString(), "2026-11-27T18:00:00.000Z");
});

test("a date without a clock opens at UTC midnight", () => {
  const text = "Your usage limit will reset on December 1";
  assert.equal(new Date(parseQuotaReset(text, now)).toISOString(), "2026-12-01T00:00:00.000Z");
});

test("no renewal time falls back to the short cooldown", () => {
  const until = quotaCooldownUntil("rate limit reached", now, 20 * 60 * 1000);
  assert.equal(until, "2026-11-26T22:20:00.000Z");
});

test("a stored message replaces a shorter cooldown", () => {
  const until = laterQuotaReset(
    "You've hit your weekly limit · resets Nov 28, 4pm (UTC)",
    "2026-11-26T22:29:36.392Z",
    now,
  );
  assert.equal(until, "2026-11-28T16:00:00.000Z");
});

test("a compact duration is read, so a long quota is not probed every twenty minutes", () => {
  const text = "error: Individual quota reached. Resets in 107h55m50s.";
  assert.equal(parseQuotaReset(text, now), now + (107 * 3600 + 55 * 60 + 50) * 1000);
  assert.equal(parseQuotaReset("retry in 45m", now), now + 45 * 60_000);
  assert.equal(parseQuotaReset("try again in 2 hours", now), now + 2 * 3_600_000);
});

test("a relative reset counts from when the message was seen, so re-reading it later does not move the reset", () => {
  const seen = Date.parse("2026-11-28T23:44:00.000Z");
  const text = "Individual quota reached. Resets in 107h55m50s.";
  const first = laterQuotaReset(text, null, seen);
  const later = laterQuotaReset(text, first, seen);
  assert.equal(later, null, "the same message read again gives no later time");
});
