import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const FACTORY_ROOT = path.resolve(__dirname, "..");

function parseIntEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(configPath = path.join(FACTORY_ROOT, "config", "repos.json")) {
  const raw = fs.readFileSync(configPath, "utf8");
  const parsed = JSON.parse(raw);

  const mergeModeEnv = process.env.FACTORY_MERGE_POLICY;
  const mergePolicy = {
    ...parsed.defaults.mergePolicy,
    ...(mergeModeEnv === "auto-all-verified" ||
    mergeModeEnv === "auto-low-risk" ||
    mergeModeEnv === "auto-verified" ||
    mergeModeEnv === "human-only"
      ? { mode: mergeModeEnv, envMode: mergeModeEnv }
      : {}),
  };

  const budgets = {
    ...parsed.defaults.budgets,
    maxFixRetries: parseIntEnv("FACTORY_MAX_FIX_RETRIES", parsed.defaults.budgets.maxFixRetries),
    maxVerifyCycles: parseIntEnv("FACTORY_MAX_VERIFY_CYCLES", parsed.defaults.budgets.maxVerifyCycles),
    stepTimeoutMin: parseIntEnv("FACTORY_STEP_TIMEOUT_MIN", parsed.defaults.budgets.stepTimeoutMin),
    rateLimitCooldownMin: parseIntEnv(
      "FACTORY_RATE_LIMIT_COOLDOWN_MIN",
      parsed.defaults.budgets.rateLimitCooldownMin
    ),
  };

  const runtime = {
    executionMode: ["docker", "sbx"].includes(process.env.FACTORY_EXECUTION_MODE || "") ? process.env.FACTORY_EXECUTION_MODE : "local",
    workerImage: process.env.FACTORY_WORKER_IMAGE || "verifyx-factory-worker:latest",
    workerCpus: process.env.FACTORY_WORKER_CPUS || "4",
    workerMemory: process.env.FACTORY_WORKER_MEMORY || "8g",
    concurrency: parseIntEnv("FACTORY_CONCURRENCY", 2),
    reposDir: process.env.FACTORY_REPOS_DIR || path.join(FACTORY_ROOT, "repos"),
    worktreesDir: process.env.FACTORY_WORKTREES_DIR || path.join(FACTORY_ROOT, "worktrees"),
    stateFile:
      process.env.FACTORY_STATE_FILE || path.join(FACTORY_ROOT, ".factory", "state.json"),
    reposVolume: process.env.FACTORY_REPOS_VOLUME || "verifyx-factory-repos",
    pnpmVolume: process.env.FACTORY_PNPM_VOLUME || "verifyx-factory-pnpm-store",
    authVolume: process.env.FACTORY_AUTH_VOLUME || "verifyx-factory-agent-auth",
    cacheVolume: process.env.FACTORY_CACHE_VOLUME || "verifyx-factory-build-cache",
    implementerDriver: process.env.FACTORY_IMPLEMENTER_DRIVER || "claude",
    implementerFailover: process.env.FACTORY_IMPLEMENTER_FAILOVER || "antigravity,cursor,devin",
    verifierDriver: process.env.FACTORY_VERIFIER_DRIVER || "cursor",
    verifierFailover: process.env.FACTORY_VERIFIER_FAILOVER || "antigravity,claude,devin",
    models: {
      claude: {
        high: process.env.CLAUDE_MODEL_HIGH || "opus",
        standard: process.env.CLAUDE_MODEL_STANDARD || "opus",
        fast: process.env.CLAUDE_MODEL_FAST || "sonnet",
      },
      cursor: {
        high: process.env.CURSOR_MODEL_HIGH || "grok-4.7-high",
        standard: process.env.CURSOR_MODEL_STANDARD || "grok-4.7-high",
        fast: process.env.CURSOR_MODEL_FAST || "grok-4.7-high",
      },
      antigravity: {
        high: process.env.ANTIGRAVITY_MODEL_HIGH || "gemini-4-neon-high",
        standard: process.env.ANTIGRAVITY_MODEL_STANDARD || "gemini-4-neon-medium",
        fast: process.env.ANTIGRAVITY_MODEL_FAST || "gemini-4-neon-low",
      },
      devin: {
        high: process.env.DEVIN_MODEL_HIGH || "default",
        standard: process.env.DEVIN_MODEL_STANDARD || "default",
        fast: process.env.DEVIN_MODEL_FAST || "default",
      },
      // "default" lets the CLI pick its own model; set e.g. CODEX_MODEL_HIGH=gpt-5-codex or GEMINI_MODEL_HIGH=gemini-2.5-pro.
      codex: {
        high: process.env.CODEX_MODEL_HIGH || "default",
        standard: process.env.CODEX_MODEL_STANDARD || "default",
        fast: process.env.CODEX_MODEL_FAST || "default",
      },
      gemini: {
        high: process.env.GEMINI_MODEL_HIGH || "default",
        standard: process.env.GEMINI_MODEL_STANDARD || "default",
        fast: process.env.GEMINI_MODEL_FAST || "default",
      },
    },
  };

  return {
    labels: parsed.labels,
    reviewBots: parsed.defaults.reviewBots,
    mergePolicy,
    budgets,
    runtime,
    repos: parsed.repos,
  };
}

export function getRepoConfig(config, repoKey) {
  const direct = config.repos[repoKey];
  if (direct) return direct;
  const byFull = Object.values(config.repos).find(
    (r) => `${r.owner}/${r.name}`.toLowerCase() === repoKey.toLowerCase()
  );
  if (byFull) return byFull;
  const known = Object.keys(config.repos).join(", ");
  throw new Error(`Unknown repository "${repoKey}". Configured repos: ${known}`);
}

export function renderPrompt(templateName, variables) {
  const filePath = path.join(FACTORY_ROOT, "prompts", `${templateName}.md`);
  let text = fs.readFileSync(filePath, "utf8");
  for (const [key, value] of Object.entries(variables)) {
    text = text.replaceAll(`{{${key}}}`, String(value ?? ""));
  }
  return text;
}
