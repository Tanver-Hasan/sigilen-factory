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

const appHeaders = (jwt) => ({ authorization: `Bearer ${jwt}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" });

/** The installation for a repo (owner/name), or the app's first installation when no repo is given. */
export async function findInstallationId({ appId, privateKey, repo = "", fetchImpl = fetch }) {
  const jwt = appJwt(appId, privateKey);
  const url = repo ? `https://api.github.com/repos/${repo}/installation` : "https://api.github.com/app/installations";
  const res = await fetchImpl(url, { headers: appHeaders(jwt), signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`GitHub App installation lookup${repo ? ` for ${repo}` : ""}: HTTP ${res.status} (is the app installed there?)`);
  const json = await res.json();
  const id = Array.isArray(json) ? json[0]?.id : json?.id;
  if (!id) throw new Error("GitHub App has no installation; install it on the repository first");
  return String(id);
}

export async function mintInstallationToken({ appId, privateKey, installationId, repo = "", permissions = null, fetchImpl = fetch }) {
  const id = installationId || (await findInstallationId({ appId, privateKey, repo, fetchImpl }));
  // Narrowed tokens (Foreman-style): only the listed permissions, only this repository.
  const narrowed = permissions ? { permissions, ...(repo ? { repositories: [String(repo).split("/").pop()] } : {}) } : null;
  const res = await fetchImpl(`https://api.github.com/app/installations/${id}/access_tokens`, {
    method: "POST",
    headers: { ...appHeaders(appJwt(appId, privateKey)), ...(narrowed ? { "content-type": "application/json" } : {}) },
    ...(narrowed ? { body: JSON.stringify(narrowed) } : {}),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`GitHub App installation token: HTTP ${res.status}`);
  const json = await res.json();
  return { token: json.token, expiresAt: json.expires_at };
}

/**
 * Configured from the app's Client ID (preferred by GitHub) or App ID, its private key (inline or file), and
 * optionally the installation ID (otherwise looked up for FACTORY_GITHUB_APP_REPO, or the app's first installation).
 */
export function appConfigFromEnv(env = process.env) {
  const key = env.FACTORY_GITHUB_APP_PRIVATE_KEY || (env.FACTORY_GITHUB_APP_PRIVATE_KEY_FILE && fs.existsSync(env.FACTORY_GITHUB_APP_PRIVATE_KEY_FILE) ? fs.readFileSync(env.FACTORY_GITHUB_APP_PRIVATE_KEY_FILE, "utf8") : "");
  const issuer = env.FACTORY_GITHUB_APP_CLIENT_ID || env.FACTORY_GITHUB_APP_ID;
  if (!issuer || !key) return null;
  return { appId: issuer, installationId: env.FACTORY_GITHUB_APP_INSTALLATION_ID || "", repo: env.FACTORY_GITHUB_APP_REPO || "", privateKey: key.replace(/\\n/g, "\n") };
}

/**
 * Mint now and every 45 minutes (tokens last an hour); no-op when the app is not configured.
 * @param {{ logger?: any, mint?: Function }} [options]
 */
export function startAppIdentity({ logger = null, mint = mintInstallationToken } = {}) {
  const cfg = appConfigFromEnv();
  if (!cfg) return null;
  let managedReadOnly = false;
  const refresh = async () => {
    try {
      const t = await mint(cfg);
      process.env.GH_TOKEN = t.token;
      process.env.FACTORY_IDENTITY = "app";
      delete process.env.FACTORY_IDENTITY_ERROR;
      // A read-only token for agents that may read GitHub (Research & Plan), unless one was configured by hand.
      if (managedReadOnly || !process.env.FACTORY_PLANNER_GH_TOKEN) {
        const ro = await mint({ ...cfg, permissions: { contents: "read", issues: "read", pull_requests: "read", metadata: "read" } }).catch(() => null);
        if (ro?.token) {
          process.env.FACTORY_PLANNER_GH_TOKEN = ro.token;
          managedReadOnly = true;
        }
      }
      logger?.info?.("github_app_token_refreshed", { expiresAt: t.expiresAt });
    } catch (err) {
      // Shown in "Needs you" (login checks); the factory keeps using GH_TOKEN meanwhile.
      process.env.FACTORY_IDENTITY_ERROR = err instanceof Error ? err.message : String(err);
      logger?.error?.("github_app_token_failed", { error: process.env.FACTORY_IDENTITY_ERROR });
    }
  };
  void refresh();
  const timer = setInterval(refresh, 45 * 60_000);
  timer.unref?.();
  return timer;
}
