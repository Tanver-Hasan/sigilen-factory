import crypto from "node:crypto";
import fs from "node:fs";

// The factory's own GitHub identity (a GitHub App): installation tokens are minted from the app's private key and
// set as GH_TOKEN, so every gh / git call acts as "<app>[bot]" with the app's limited permissions (it can only do
// what the installation allows, and branch rules can stop it from pushing to main or merging its own work).

const b64url = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");

/** RS256 JWT that authenticates as the app itself (valid ~9 minutes). */
export function appJwt(appId, privateKeyPem, now = Math.floor(Date.now() / 1000)) {
  const head = b64url({ alg: "RS256", typ: "JWT" });
  const body = b64url({ iat: now - 60, exp: now + 9 * 60, iss: String(appId) });
  const sig = crypto.createSign("RSA-SHA256").update(`${head}.${body}`).sign(privateKeyPem).toString("base64url");
  return `${head}.${body}.${sig}`;
}

export async function mintInstallationToken({ appId, privateKey, installationId, fetchImpl = fetch }) {
  const res = await fetchImpl(`https://api.github.com/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    headers: { authorization: `Bearer ${appJwt(appId, privateKey)}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`GitHub App installation token: HTTP ${res.status}`);
  const json = await res.json();
  return { token: json.token, expiresAt: json.expires_at };
}

/** Configured from FACTORY_GITHUB_APP_ID, FACTORY_GITHUB_APP_INSTALLATION_ID and the private key (inline or file). */
export function appConfigFromEnv(env = process.env) {
  const key = env.FACTORY_GITHUB_APP_PRIVATE_KEY || (env.FACTORY_GITHUB_APP_PRIVATE_KEY_FILE && fs.existsSync(env.FACTORY_GITHUB_APP_PRIVATE_KEY_FILE) ? fs.readFileSync(env.FACTORY_GITHUB_APP_PRIVATE_KEY_FILE, "utf8") : "");
  if (!env.FACTORY_GITHUB_APP_ID || !env.FACTORY_GITHUB_APP_INSTALLATION_ID || !key) return null;
  return { appId: env.FACTORY_GITHUB_APP_ID, installationId: env.FACTORY_GITHUB_APP_INSTALLATION_ID, privateKey: key.replace(/\\n/g, "\n") };
}

/**
 * Mint now and every 45 minutes (tokens last an hour); no-op when the app is not configured.
 * @param {{ logger?: any, mint?: Function }} [options]
 */
export function startAppIdentity({ logger = null, mint = mintInstallationToken } = {}) {
  const cfg = appConfigFromEnv();
  if (!cfg) return null;
  const refresh = async () => {
    try {
      const t = await mint(cfg);
      process.env.GH_TOKEN = t.token;
      process.env.FACTORY_IDENTITY = "app";
      logger?.info?.("github_app_token_refreshed", { expiresAt: t.expiresAt });
    } catch (err) {
      logger?.error?.("github_app_token_failed", { error: err instanceof Error ? err.message : String(err) });
    }
  };
  void refresh();
  const timer = setInterval(refresh, 45 * 60_000);
  timer.unref?.();
  return timer;
}
