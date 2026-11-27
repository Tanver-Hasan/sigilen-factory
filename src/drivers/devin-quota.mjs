const USER_STATUS_PATH = "/exa.seat_management_pb.SeatManagementService/GetUserStatus";

export function assessDevinQuota(summary) {
  if (!summary || typeof summary !== "object") {
    return { limited: false, scope: null, resetUnix: null };
  }
  const daily = summary.dailyQuotaRemainingPercent;
  const weekly = summary.weeklyQuotaRemainingPercent;
  const overage = Number(summary.overageBalanceMicros ?? 0);
  const quotaPlan = summary.billingStrategy === "BILLING_STRATEGY_QUOTA";
  const dailyOut = daily === 0;
  const weeklyOut = weekly === 0 || (weekly == null && quotaPlan && summary.requestUsage === true);
  if (!(dailyOut || weeklyOut) || overage > 0) {
    return { limited: false, scope: null, resetUnix: null };
  }
  const resetUnix = Number(weeklyOut ? summary.weeklyQuotaResetAtUnix : summary.dailyQuotaResetAtUnix);
  return {
    limited: true,
    scope: weeklyOut ? "weekly" : "daily",
    resetUnix: Number.isFinite(resetUnix) && resetUnix > 0 ? resetUnix : null,
  };
}

export function devinQuotaDetail(assessment, nowMs = Date.now()) {
  const scope = assessment?.scope === "daily" ? "Daily" : "Weekly";
  const resetMs = assessment?.resetUnix ? assessment.resetUnix * 1000 : 0;
  if (resetMs > nowMs) {
    return `${scope} quota reached. Resets ${new Date(resetMs).toISOString().slice(0, 16)} UTC.`;
  }
  return `${scope} quota reached.`;
}

const QUOTA_PROBE_SCRIPT = String.raw`
(async () => {
const fs = require("node:fs");
const home = process.env.HOME || "/agent-home";
const text = fs.readFileSync(home + "/.local/share/devin/credentials.toml", "utf8");
const values = {};
for (const line of text.split(/\n/)) {
  const match = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*"(.*)"\s*$/);
  if (match) values[match[1]] = match[2];
}
const key = values.windsurf_api_key || "";
const base = String(values.api_server_url || "https://server.codeium.com").replace(/\/$/, "");
if (!key) {
  process.stdout.write(JSON.stringify({ ok: false, reason: "missing_credentials" }));
  process.exit(0);
}
const response = await fetch(base + "${USER_STATUS_PATH}", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: "Bearer " + key },
  body: JSON.stringify({
    metadata: {
      apiKey: key,
      ideName: "devin",
      ideVersion: "3000.15.14",
      extensionName: "devin",
      extensionVersion: "3000.15.14",
      locale: "en",
    },
  }),
});
const payload = await response.json().catch(() => null);
const plan = payload?.userStatus?.planStatus || payload?.planStatus || null;
const info = plan?.planInfo || {};
const present = plan && Object.prototype.hasOwnProperty.call(plan, "weeklyQuotaRemainingPercent");
process.stdout.write(JSON.stringify({
  ok: response.ok,
  status: response.status,
  billingStrategy: info.billingStrategy || "",
  dailyQuotaRemainingPercent: plan && Object.prototype.hasOwnProperty.call(plan, "dailyQuotaRemainingPercent") ? plan.dailyQuotaRemainingPercent : null,
  weeklyQuotaRemainingPercent: present ? plan.weeklyQuotaRemainingPercent : null,
  overageBalanceMicros: plan?.overageBalanceMicros ?? null,
  dailyQuotaResetAtUnix: plan?.dailyQuotaResetAtUnix ?? null,
  weeklyQuotaResetAtUnix: plan?.weeklyQuotaResetAtUnix ?? null,
  requestUsage: Boolean(info.devinInfo?.requestUsageAction),
}));
})().catch((error) => {
  process.stdout.write(JSON.stringify({ ok: false, reason: String(error && error.message || error) }));
  process.exit(1);
});
`;

export async function readDevinQuota({ sandboxRunner, runtime, worktreePath, baseRepoPath }) {
  const result = await sandboxRunner({
    runtime,
    worktreePath,
    baseRepoPath,
    command: "node",
    args: ["-e", QUOTA_PROBE_SCRIPT],
    stdin: null,
    readOnly: true,
    timeoutMs: 20_000,
  });
  if (!result || result.code !== 0) return null;
  try {
    return JSON.parse(String(result.stdout || "").trim());
  } catch {
    return null;
  }
}
