import crypto from "node:crypto";
import { dispatch } from "@flue/runtime";
import { createAgentRouter } from "@flue/runtime/routing";
import { Cron } from "croner";
import { Hono } from "hono";
import { FactoryDirector } from "./agents/factory-director.ts";
import { getRepoConfig, loadConfig } from "./config.mjs";
import { validateDeployedService } from "./deploy-check.mjs";
import { createLogger } from "./logger.mjs";
import { loadBacklogPlan } from "./orchestrator.mjs";
import { selectModelTier } from "./scheduler.mjs";
import { StateStore } from "./state.mjs";
import { renderControlUiHtml } from "./ui.ts";
import { routeGitHubWebhook, verifyGitHubWebhookSignature } from "./webhook.ts";

const logger = createLogger({ service: "verifyx-factory-flue" });
const app = new Hono();

// Optional bearer token protection when exposing the local server beyond localhost.
const apiToken = process.env.FACTORY_API_TOKEN || "";
if (apiToken) {
  const tokenBuf = Buffer.from(apiToken, "utf8");
  const requireBearer = async (c: Parameters<Parameters<typeof app.use>[1]>[0], next: () => Promise<void>) => {
    const auth = c.req.header("authorization") || "";
    const provided = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const providedBuf = Buffer.from(provided, "utf8");
    if (providedBuf.length !== tokenBuf.length || !crypto.timingSafeEqual(providedBuf, tokenBuf)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    return next();
  };
  app.use("/agents/*", requireBearer);
  app.use("/api/*", requireBearer);
}

app.get("/healthz", (c) => c.json({ ok: true, runtime: "flue-2.3" }));

app.get("/", (c) =>
  c.html(
    renderControlUiHtml({
      defaultRepo: process.env.FACTORY_REPO || "VerifyX",
      defaultEpic: process.env.FACTORY_EPIC || "541",
    })
  )
);

app.get("/api/status", (c) => {
  const config = loadConfig();
  const state = new StateStore(config.runtime.stateFile);
  return c.json({
    executionMode: config.runtime.executionMode,
    mergePolicy: config.mergePolicy.mode,
    directorModel: process.env.FLUE_DIRECTOR_MODEL || "anthropic/claude-haiku-4-5",
    drivers: {
      implementer: `${config.runtime.implementerDriver} -> ${config.runtime.implementerFailover}`,
      verifier: `${config.runtime.verifierDriver} -> ${config.runtime.verifierFailover}`,
    },
    cooldowns: state.data.driverCooldowns,
    items: state.listItems(),
  });
});

app.get("/api/plan", async (c) => {
  try {
    const config = loadConfig();
    const repoKey = c.req.query("repo") || process.env.FACTORY_REPO || "VerifyX";
    const epicParam = c.req.query("epic");
    const epicNumber = epicParam ? Number.parseInt(epicParam, 10) : null;
    const repoConfig = getRepoConfig(config, repoKey);

    const { epic, plan } = await loadBacklogPlan({
      config,
      repoConfig,
      epicNumber: Number.isInteger(epicNumber) ? epicNumber : null,
      requireQueuedLabel: c.req.query("queuedOnly") === "true",
    });

    return c.json({
      repo: `${repoConfig.owner}/${repoConfig.name}`,
      epic: epic
        ? { number: epic.number, title: epic.title, progress: epic.subIssuesSummary }
        : null,
      eligible: plan.eligible.map((item) => ({
        number: item.issue.number,
        title: item.issue.title,
        tier: selectModelTier(item.issue.labels),
        labels: item.issue.labels,
      })),
      skipped: plan.skipped
        .filter((s) => s.reason !== "already_closed")
        .map((s) => ({
          number: s.issue.number,
          title: s.issue.title,
          reason: s.reason,
          openDeps: s.openDeps ?? [],
        })),
      closedCount: plan.skipped.filter((s) => s.reason === "already_closed").length,
    });
  } catch (err) {
    logger.error("api_plan_failed", { error: err instanceof Error ? err.message : String(err) });
    return c.json({ error: "Failed to load Epic backlog plan" }, 500);
  }
});

app.get("/api/validate", async (c) => {
  try {
    const service = c.req.query("service") || "platform-idp";
    const tenant = c.req.query("tenant") || null;
    const report = await validateDeployedService({ service, tenant });
    return c.json(report, report.verdict === "PASS" ? 200 : 502);
  } catch (err) {
    logger.error("api_validate_failed", { error: err instanceof Error ? err.message : String(err) });
    return c.json({ error: err instanceof Error ? err.message : "Validation failed" }, 400);
  }
});

// Verified GitHub webhook ingress -> durably dispatches into FactoryDirector
app.post("/webhooks/github", async (c) => {
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  const rawBody = await c.req.text();
  const signature = c.req.header("x-hub-signature-256");

  if (!verifyGitHubWebhookSignature(rawBody, signature, secret)) {
    logger.warn("github_webhook_rejected");
    return c.json({ error: "invalid_signature" }, 401);
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return c.json({ error: "invalid_json" }, 400);
  }

  const eventName = c.req.header("x-github-event") || "";
  const deliveryId = c.req.header("x-github-delivery") || "";
  const config = loadConfig();
  const directive = routeGitHubWebhook(eventName, payload, config.labels.queued);

  if (!directive) {
    return c.json({ ignored: true, event: eventName }, 200);
  }

  const receipt = await dispatch(FactoryDirector, {
    id: directive.conversationId,
    message: {
      kind: "signal",
      type: directive.signalType,
      body: directive.body,
      attributes: {
        repo: directive.repoName,
        event: eventName,
        deliveryId,
      },
    },
  });

  logger.info("github_webhook_dispatched", {
    event: eventName,
    repo: directive.repoName,
    conversationId: directive.conversationId,
  });

  return c.json({ accepted: true, receipt }, 202);
});

// Mount durable Flue agent routes: POST/GET /agents/factory/:id
app.route("/agents/factory", createAgentRouter(FactoryDirector));

// Optional built-in cron trigger (enable with FACTORY_CRON_ENABLED=true)
if (process.env.FACTORY_CRON_ENABLED === "true") {
  const schedule = process.env.FACTORY_CRON_SCHEDULE || "*/10 * * * *";
  const repo = process.env.FACTORY_REPO || "VerifyX";
  const epic = process.env.FACTORY_EPIC || "541";

  new Cron(
    schedule,
    {
      protect: true,
      catch: (err) =>
        logger.error("cron_dispatch_failed", {
          error: err instanceof Error ? err.message : String(err),
        }),
    },
    async () => {
      await dispatch(FactoryDirector, {
        id: `factory-${repo.toLowerCase()}`,
        message: {
          kind: "signal",
          type: "schedule",
          body: `Scheduled factory tick: run run_factory_pass for repo ${repo} on epic ${epic} with maxSubtasks=1.`,
          attributes: {
            repo,
            epic,
            scheduledAt: new Date().toISOString(),
          },
        },
      });
    }
  );
  logger.info("cron_schedule_armed", { schedule, repo, epic });
}

export default app;
