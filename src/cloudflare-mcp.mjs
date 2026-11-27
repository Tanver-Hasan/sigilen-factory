import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const CLOUDFLARE_CODE_MODE_URL = "https://mcp.cloudflare.com/mcp";
const OAUTH_ISSUER = "https://mcp.cloudflare.com";

export const CLOUDFLARE_MCP_SCOPES = [
  "offline_access",
  "user:read",
  "account:read",
  "workers-scripts.read",
  "workers-scripts.content_read",
  "workers-scripts.metadata_read",
  "workers-tail.read",
  "workers-observability.read",
  "workers-routes.read",
  "d1.read",
  "zone.read",
  "zone-waf.read",
  "account-waf.read",
  "logs.read",
  "zone-observability.read",
].join(" ");

const oauthSessions = new Map();
let lastProbe = null;

export function cloudflareMcpTokenFile() {
  if (process.env.FACTORY_CLOUDFLARE_MCP_FILE) return process.env.FACTORY_CLOUDFLARE_MCP_FILE;
  const stateFile = process.env.FACTORY_STATE_FILE || "/state/state.json";
  return path.join(path.dirname(stateFile), "cloudflare-mcp.json");
}

function readStored() {
  try {
    const parsed = JSON.parse(fs.readFileSync(cloudflareMcpTokenFile(), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function readRecord() {
  const parsed = readStored();
  if (!parsed || typeof parsed.accessToken !== "string" || !parsed.accessToken) return null;
  return parsed;
}

function tokenIsCurrent(record, now = Date.now()) {
  if (!record?.accessToken) return false;
  const expires = Date.parse(record.expiresAt || "");
  if (!Number.isFinite(expires)) return true;
  return expires - 60_000 > now;
}

function rememberExpiredLogin(record, detail) {
  const previousToken = record?.accessToken || "";
  writeRecord({
    version: 1,
    mode: "code",
    url: CLOUDFLARE_CODE_MODE_URL,
    loginExpired: true,
    expiredAt: new Date().toISOString(),
    clientId: record?.clientId || "",
  });
  if (previousToken && process.env.CLOUDFLARE_READONLY_API_TOKEN === previousToken) {
    delete process.env.CLOUDFLARE_READONLY_API_TOKEN;
  }
  lastProbe = {
    ok: false,
    codeMode: false,
    tools: [],
    detail,
    checkedAt: new Date().toISOString(),
  };
}

function writeRecord(record) {
  const file = cloudflareMcpTokenFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows may ignore the mode. The file still stays out of git.
  }
}

export function loadCloudflareMcpAuth() {
  const record = readRecord();
  if (record?.accessToken && !process.env.CLOUDFLARE_READONLY_API_TOKEN) {
    process.env.CLOUDFLARE_READONLY_API_TOKEN = record.accessToken;
  }
  return { configured: Boolean(activeToken()) };
}

function activeToken() {
  return process.env.CLOUDFLARE_READONLY_API_TOKEN || readRecord()?.accessToken || "";
}

export function cloudflareMcpPublicStatus() {
  const stored = readStored();
  const record = stored?.accessToken ? stored : null;
  const configured = Boolean(activeToken());
  if (stored?.loginExpired && !record) {
    return {
      url: CLOUDFLARE_CODE_MODE_URL,
      mode: "code",
      status: "auth_error",
      auth: "Login expired",
      login: "expired",
      detail: "Cloudflare login expired. Sign in again.",
      tools: ["search", "execute"],
      expiresAt: stored.expiredAt || null,
      checkedAt: lastProbe?.checkedAt || null,
    };
  }
  if (!configured) {
    return {
      url: CLOUDFLARE_CODE_MODE_URL,
      mode: "code",
      status: "unconfigured",
      auth: "Not signed in",
      login: "signed_out",
      detail: "Code mode uses search() and execute(). Sign in with Cloudflare, or paste a read-only API token.",
      tools: ["search", "execute"],
      expiresAt: null,
      checkedAt: null,
    };
  }
  const expired = record?.expiresAt && !tokenIsCurrent(record) && !record.refreshToken;
  if (expired) {
    return {
      url: CLOUDFLARE_CODE_MODE_URL,
      mode: "code",
      status: "auth_error",
      auth: "Login expired",
      login: "expired",
      detail: "Cloudflare login expired. Sign in again or paste a new read-only token.",
      tools: lastProbe?.tools || ["search", "execute"],
      expiresAt: record.expiresAt,
      checkedAt: lastProbe?.checkedAt || null,
    };
  }
  if (!lastProbe) {
    return {
      url: CLOUDFLARE_CODE_MODE_URL,
      mode: "code",
      status: "saved",
      auth: "Token saved",
      login: "ok",
      detail: "Token is saved. Check the connection to confirm code mode.",
      tools: ["search", "execute"],
      expiresAt: record?.expiresAt || null,
      checkedAt: null,
    };
  }
  return {
    url: CLOUDFLARE_CODE_MODE_URL,
    mode: "code",
    status: lastProbe.ok && lastProbe.codeMode ? "connected" : "auth_error",
    auth: "Token saved",
    login: lastProbe.ok || !/expired|rejected|sign in again|session ended|invalid token|authentication failed/i.test(lastProbe.detail || "") ? "ok" : "expired",
    detail: lastProbe.detail,
    tools: lastProbe.tools,
    expiresAt: record?.expiresAt || null,
    checkedAt: lastProbe.checkedAt,
  };
}

export function assessCloudflareMcpTools(tools = []) {
  const names = tools.map((tool) => tool?.name).filter((name) => typeof name === "string" && name.length > 0);
  const codeMode = names.includes("search") && names.includes("execute") && names.length <= 12;
  return {
    codeMode,
    tools: names,
    detail: codeMode
      ? "Code mode: search() and execute()."
      : "Cloudflare MCP is not in code mode. Expected search() and execute(), not one tool per API call.",
  };
}

export function parseMcpMessages(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [parsed];
  }
  const messages = [];
  for (const line of trimmed.split(/\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    messages.push(JSON.parse(payload));
  }
  return messages;
}

async function mcpCall(token, method, params, sessionId, fetchImpl) {
  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const response = await fetchImpl(CLOUDFLARE_CODE_MODE_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await response.text();
  return {
    status: response.status,
    sessionId: response.headers.get("mcp-session-id") || sessionId || "",
    messages: parseMcpMessages(text),
  };
}

export async function probeCloudflareMcp(token = activeToken(), { fetchImpl = fetch } = {}) {
  const checkedAt = new Date().toISOString();
  if (!token) {
    lastProbe = { ok: false, codeMode: false, tools: [], detail: "Not signed in.", checkedAt };
    return lastProbe;
  }
  try {
    const initialized = await mcpCall(
      token,
      "initialize",
      { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "verifyx-factory", version: "0.1.0" } },
      "",
      fetchImpl,
    );
    if (initialized.status === 401 || initialized.status === 403) {
      lastProbe = { ok: false, codeMode: false, tools: [], detail: "Cloudflare rejected the saved token.", checkedAt };
      return lastProbe;
    }
    const listed = await mcpCall(token, "tools/list", {}, initialized.sessionId, fetchImpl);
    const message = listed.messages.find((entry) => Array.isArray(entry?.result?.tools)) || listed.messages[0];
    const assessment = assessCloudflareMcpTools(message?.result?.tools || []);
    lastProbe = { ok: listed.status >= 200 && listed.status < 300 && assessment.codeMode, ...assessment, checkedAt };
    return lastProbe;
  } catch (error) {
    lastProbe = {
      ok: false,
      codeMode: false,
      tools: [],
      detail: error instanceof Error ? error.message : "Cloudflare MCP check failed.",
      checkedAt,
    };
    return lastProbe;
  }
}

export async function saveCloudflareMcpToken(token, options = {}) {
  const cleaned = String(token || "").trim();
  if (cleaned.length < 20 || /[\s]/.test(cleaned)) {
    return { ok: false, error: "Paste a Cloudflare API token or finish the Cloudflare sign-in." };
  }
  const previousProbe = lastProbe;
  const probed = await probeCloudflareMcp(cleaned, options);
  if (!probed.ok || !probed.codeMode) {
    lastProbe = previousProbe;
    return { ok: false, error: probed.detail };
  }
  const previous = readRecord() || {};
  writeRecord({
    version: 1,
    mode: "code",
    url: CLOUDFLARE_CODE_MODE_URL,
    accessToken: cleaned,
    refreshToken: options.refreshToken || previous.refreshToken || "",
    expiresAt: options.expiresAt || previous.expiresAt || null,
    clientId: options.clientId || previous.clientId || "",
    savedAt: new Date().toISOString(),
  });
  process.env.CLOUDFLARE_READONLY_API_TOKEN = cleaned;
  return { ok: true, mcp: cloudflareMcpPublicStatus() };
}

let cloudflareRefreshInFlight = null;

async function refreshCloudflareMcpToken(record, fetchImpl) {
  const response = await fetchImpl(`${OAUTH_ISSUER}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: record.refreshToken,
      client_id: record.clientId || "",
      resource: CLOUDFLARE_CODE_MODE_URL,
    }),
  });
  const payload = await response.json().catch(() => ({}));
  const accessToken = payload.access_token || "";
  if (!response.ok || !accessToken) {
    rememberExpiredLogin(record, "Cloudflare login expired. Sign in again.");
    return "";
  }
  const expiresIn = Number(payload.expires_in || 3600);
  const next = {
    ...record,
    accessToken,
    refreshToken: payload.refresh_token || "",
    expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
    loginExpired: false,
    savedAt: new Date().toISOString(),
  };
  writeRecord(next);
  process.env.CLOUDFLARE_READONLY_API_TOKEN = accessToken;
  return accessToken;
}

export async function ensureCloudflareMcpAccessToken({ fetchImpl = fetch } = {}) {
  const record = readRecord();
  if (!record) return activeToken();
  if (tokenIsCurrent(record)) {
    if (!process.env.CLOUDFLARE_READONLY_API_TOKEN) process.env.CLOUDFLARE_READONLY_API_TOKEN = record.accessToken;
    return record.accessToken;
  }
  if (!record.refreshToken || !record.clientId) {
    rememberExpiredLogin(record, "Cloudflare login expired. Sign in again.");
    return "";
  }
  if (!cloudflareRefreshInFlight) {
    cloudflareRefreshInFlight = refreshCloudflareMcpToken(record, fetchImpl).finally(() => {
      cloudflareRefreshInFlight = null;
    });
  }
  return cloudflareRefreshInFlight;
}

export function clearCloudflareMcpToken() {
  const record = readRecord();
  const file = cloudflareMcpTokenFile();
  if (fs.existsSync(file)) fs.unlinkSync(file);
  if (record?.accessToken && process.env.CLOUDFLARE_READONLY_API_TOKEN === record.accessToken) {
    delete process.env.CLOUDFLARE_READONLY_API_TOKEN;
  }
  lastProbe = null;
  return cloudflareMcpPublicStatus();
}

function rememberSession(session) {
  oauthSessions.set(session.state, session);
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [key, value] of oauthSessions) {
    if (value.createdAt < cutoff) oauthSessions.delete(key);
  }
}

/** @param {{ redirectUri?: string, fetchImpl?: typeof fetch }} [options] */
export async function startCloudflareMcpOAuth({ redirectUri, fetchImpl = fetch } = {}) {
  if (!redirectUri || !/^https?:\/\//.test(redirectUri)) {
    return { ok: false, error: "Cloudflare sign-in needs an http(s) callback URL." };
  }
  const registered = await fetchImpl(`${OAUTH_ISSUER}/register`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: "VerifyX Factory",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: CLOUDFLARE_MCP_SCOPES,
    }),
  });
  const client = await registered.json().catch(() => ({}));
  if (!registered.ok || !client.client_id) {
    return { ok: false, error: client.error_description || client.error || "Cloudflare did not register the factory sign-in." };
  }
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = crypto.randomBytes(24).toString("base64url");
  rememberSession({ state, verifier, redirectUri, clientId: client.client_id, createdAt: Date.now() });
  const url = new URL(`${OAUTH_ISSUER}/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", client.client_id);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", CLOUDFLARE_MCP_SCOPES);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("resource", CLOUDFLARE_CODE_MODE_URL);
  return { ok: true, url: url.toString() };
}

/** @param {{ code?: string, state?: string, fetchImpl?: typeof fetch }} [options] */
export async function completeCloudflareMcpOAuth({ code, state, fetchImpl = fetch } = {}) {
  const session = oauthSessions.get(String(state || ""));
  if (!session || !code) {
    return { ok: false, error: "This Cloudflare sign-in expired. Start it again from Skills & MCP." };
  }
  oauthSessions.delete(session.state);
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: String(code),
    redirect_uri: session.redirectUri,
    client_id: session.clientId,
    code_verifier: session.verifier,
    resource: CLOUDFLARE_CODE_MODE_URL,
  });
  const response = await fetchImpl(`${OAUTH_ISSUER}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) {
    return { ok: false, error: payload.error_description || payload.error || "Cloudflare did not return a token." };
  }
  const expiresAt = payload.expires_in ? new Date(Date.now() + Number(payload.expires_in) * 1000).toISOString() : null;
  return saveCloudflareMcpToken(payload.access_token, {
    fetchImpl,
    refreshToken: payload.refresh_token || "",
    expiresAt,
    clientId: session.clientId,
  });
}

export function cloudflareOAuthRedirectUri(requestUrl, forwardedProto, forwardedHost) {
  let host = forwardedHost || "";
  let proto = forwardedProto || "";
  try {
    const url = new URL(requestUrl);
    host = host || url.host;
    proto = proto || url.protocol.replace(":", "");
  } catch {
    host = host || "127.0.0.1:3000";
    proto = proto || "http";
  }
  return `${proto}://${host}/oauth/cloudflare/callback`;
}
