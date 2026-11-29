import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createQuotaReopenScheduler, planQuotaReopens } from "../src/drivers/quota-reopen.mjs";
import { StateStore } from "../src/state.mjs";

test("a known quota reset schedules one probe at that time", () => {
  const now = Date.parse("2026-11-26T22:00:00.000Z");
  const plans = planQuotaReopens(
    {
      devin: { until: "2026-11-29T08:00:00.000Z", reason: "subscription_rate_limit" },
      cursor: { until: "2026-11-26T22:30:00.000Z", reason: "auth_or_credit_error" },
    },
    now,
  );
  assert.deepEqual(plans.map((plan) => plan.driver), ["cursor", "devin"], "every cooldown is checked when it ends, not only quota limits");
  assert.equal(plans[1].delayMs, Date.parse("2026-11-29T08:00:00.000Z") - now);
});

test("the scheduler keeps a single timer and replaces it when the reset time changes", () => {
  const scheduled = [];
  const canceled = [];
  let clock = Date.parse("2026-11-26T22:00:00.000Z");
  const scheduler = createQuotaReopenScheduler({
    now: () => clock,
    schedule(fn, delay) {
      const handle = { fn, delay };
      scheduled.push(handle);
      return handle;
    },
    cancel(handle) {
      canceled.push(handle);
    },
  });
  const first = scheduler.sync(
    { devin: { until: "2026-11-29T08:00:00.000Z", reason: "subscription_rate_limit" } },
    () => {},
  );
  const second = scheduler.sync(
    { devin: { until: "2026-11-29T08:00:00.000Z", reason: "subscription_rate_limit" } },
    () => {},
  );
  assert.equal(first.changed, true);
  assert.equal(second.changed, false);
  assert.equal(scheduled.length, 1);
  scheduler.sync(
    { devin: { until: "2026-11-30T08:00:00.000Z", reason: "subscription_rate_limit" } },
    () => {},
  );
  assert.equal(canceled.length, 1);
  assert.equal(scheduled.length, 2);
  assert.equal(scheduled[1].delay, Date.parse("2026-11-30T08:00:00.000Z") - clock);
});

test("a subscription quota cooldown stays rate limited until the reopen probe", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quota-reopen-"));
  const store = new StateStore(path.join(dir, "state.json"));
  store.data.driverCooldowns = {
    devin: { until: "2020-01-01T00:00:00.000Z", reason: "subscription_rate_limit" },
    claude: { until: "2020-01-01T00:00:00.000Z", reason: "auth_or_credit_error" },
  };
  store.data.driverHealth = {
    devin: { status: "rate_limited", detail: "Weekly quota reached." },
    claude: { status: "auth_error", detail: "login" },
  };
  // Past-due cooldowns are dropped, but neither CLI is marked usable: a probe or a successful run must confirm it
  // (flipping straight back to "ready" re-claimed work every few seconds and paused again; see f788f6e).
  const expired = store.pruneExpiredCooldowns(Date.parse("2026-11-26T22:00:00.000Z"));
  assert.deepEqual(expired.sort(), ["claude", "devin"]);
  assert.equal(store.data.driverHealth.devin.status, "rate_limited");
  assert.equal(store.data.driverHealth.claude.status, "auth_error");
  fs.rmSync(dir, { recursive: true, force: true });
});
