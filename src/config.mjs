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
    ...(mergeModeEnv === "auto-low-risk" || mergeModeEnv === "human-only"
      ? { mode: mergeModeEnv }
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
    executionMode: process.env.FACTORY_EXECUTION_MODE === "docker" ? "docker" : "local",
    workerImage: process.env.FACTORY_WORKER_IMAGE || "verifyx-factory-worker:latest",
    workerCpus: process.env.FACTORY_WORKER_CPUS || "4",
    workerMemory: process.env.FACTORY_WORKER_MEMORY || "8g",
    reposDir: process.env.FACTORY_REPOS_DIR || path.join(FACTORY_ROOT, "repos"),
    worktreesDir: process.env.FACTORY_WORKTREES_DIR || path.join(FACTORY_ROOT, "worktrees"),
    stateFile:
      process.env.FACTORY_STATE_FILE || path.join(FACTORY_ROOT, ".factory", "state.json"),
    reposVolume: process.env.FACTORY_REPOS_VOLUME || "verifyx-factory-repos",
    pnpmVolume: process.env.FACTORY_PNPM_VOLUME || "verifyx-factory-pnpm-store",
    authVolume: process.env.FACTORY_AUTH_VOLUME || "verifyx-factory-agent-auth",
    implementerDriver: process.env.FACTORY_IMPLEMENTER_DRIVER || "claude",
    implementerFailover: process.env.FACTORY_IMPLEMENTER_FAILOVER || "cursor",
    verifierDriver: process.env.FACTORY_VERIFIER_DRIVER || "cursor",
    verifierFailover: process.env.FACTORY_VERIFIER_FAILOVER || "claude",
    models: {
      claude: {
        high: process.env.CLAUDE_MODEL_HIGH || "opus",
        standard: process.env.CLAUDE_MODEL_STANDARD || "sonnet",
        fast: process.env.CLAUDE_MODEL_FAST || "haiku",
      },
      cursor: {
        high: process.env.CURSOR_MODEL_HIGH || "claude-4.5-opus-high-thinking",
        standard: process.env.CURSOR_MODEL_STANDARD || "claude-4.5-sonnet",
        fast: process.env.CURSOR_MODEL_FAST || "composer-1",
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
