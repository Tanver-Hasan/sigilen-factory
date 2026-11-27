import assert from "node:assert/strict";
import test from "node:test";
import { assessDevinQuota, devinQuotaDetail } from "../src/drivers/devin-quota.mjs";

test("an omitted weekly quota with a raise-limit action is rate limited", () => {
  const assessment = assessDevinQuota({
    billingStrategy: "BILLING_STRATEGY_QUOTA",
    dailyQuotaRemainingPercent: 100,
    weeklyQuotaRemainingPercent: null,
    overageBalanceMicros: "-130923",
    weeklyQuotaResetAtUnix: "1795939200",
    requestUsage: true,
  });
  assert.equal(assessment.limited, true);
  assert.equal(assessment.scope, "weekly");
  assert.match(devinQuotaDetail(assessment, Date.parse("2026-11-26T21:00:00Z")), /Weekly quota reached/);
});

test("remaining daily and weekly quota stays healthy", () => {
  const assessment = assessDevinQuota({
    billingStrategy: "BILLING_STRATEGY_QUOTA",
    dailyQuotaRemainingPercent: 40,
    weeklyQuotaRemainingPercent: 15,
    overageBalanceMicros: "0",
    requestUsage: false,
  });
  assert.equal(assessment.limited, false);
});

test("positive overage balance keeps Devin available after the included quota is gone", () => {
  const assessment = assessDevinQuota({
    billingStrategy: "BILLING_STRATEGY_QUOTA",
    dailyQuotaRemainingPercent: 0,
    weeklyQuotaRemainingPercent: 0,
    overageBalanceMicros: "5000000",
    requestUsage: true,
  });
  assert.equal(assessment.limited, false);
});
