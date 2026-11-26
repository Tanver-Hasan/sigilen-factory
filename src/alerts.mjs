/**
 * Exception-Only Factory Alerts (Slack / Discord / Generic Webhook).
 * Fires ONLY on high-signal events that need human attention or mark an Epic milestone:
 *   - needs_owner_approval
 *   - deploy_failed_paused (auth/subscription/quota)
 *   - maintain_drift
 *   - epic_completed
 */
export async function sendFactoryAlert({
  kind = "",
  event = "",
  title,
  detail = "",
  url = "",
  repo = "",
  issue = null,
  logger = null,
  env = process.env,
  fetchImpl = globalThis.fetch,
}) {
  const alertKind = kind || event || "alert";
  const slackUrl = env.FACTORY_SLACK_WEBHOOK_URL || "";
  const discordUrl = env.FACTORY_DISCORD_WEBHOOK_URL || "";
  const genericUrl = env.FACTORY_ALERT_WEBHOOK_URL || "";
  if (!slackUrl && !discordUrl && !genericUrl) {
    return { sent: false, channels: [] };
  }

  const icon =
    alertKind === "epic_completed"
      ? "✅"
      : alertKind === "deploy_failed_paused"
        ? "🚨"
        : alertKind === "maintain_drift"
          ? "⚠️"
          : "✋";
  const header = `${icon} [VerifyX Factory] ${title}`;
  const lines = [
    header,
    repo ? `Repo: ${repo}${issue ? ` #${issue}` : ""}` : "",
    detail ? detail.slice(0, 500) : "",
    url ? `Link: ${url}` : "",
  ].filter(Boolean);
  const text = lines.join("\n");

  const channels = [];
  const postJson = async (targetUrl, payload, channelName) => {
    try {
      const res = await fetchImpl(targetUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8_000),
      });
      if (res?.ok) channels.push(channelName);
    } catch (err) {
      logger?.warn("factory_alert_delivery_failed", {
        channel: channelName,
        kind: alertKind,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const tasks = [];
  if (slackUrl) tasks.push(postJson(slackUrl, { text }, "slack"));
  if (discordUrl) tasks.push(postJson(discordUrl, { content: text }, "discord"));
  if (genericUrl) {
    tasks.push(
      postJson(
        genericUrl,
        { ts: new Date().toISOString(), kind: alertKind, event: alertKind, title, detail, url, repo, issue },
        "webhook"
      )
    );
  }
  await Promise.all(tasks);
  if (channels.length > 0) {
    logger?.info("factory_alert_sent", { kind: alertKind, issue, channels });
  }
  return { sent: channels.length > 0, channels };
}
