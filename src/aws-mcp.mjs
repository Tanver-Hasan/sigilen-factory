import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const AWS_MCP_REGIONS = [
  "us-east-1",
  "us-west-2",
  "ap-southeast-1",
  "ap-southeast-2",
  "ap-northeast-1",
  "eu-central-1",
  "eu-west-1",
  "eu-west-2",
];

const oauthSessions = new Map();
let lastProbe = null;
let refreshInFlight = null;

export function awsMcpRegion(region = process.env.FACTORY_AWS_MCP_REGION || "us-east-1") {
  return AWS_MCP_REGIONS.includes(region) ? region : "us-east-1";
}

export function awsMcpUrl(region = awsMcpRegion()) {
  return `https://aws-mcp.${awsMcpRegion(region)}.api.aws/mcp`;
}

function oauthIssuer(region) {
  return `https://${awsMcpRegion(region)}.oauth.signin.aws`;
}

export function awsMcpTokenFile() {
  if (process.env.FACTORY_AWS_MCP_FILE) return process.env.FACTORY_AWS_MCP_FILE;
  const stateFile = process.env.FACTORY_STATE_FILE || "/state/state.json";
  return path.join(path.dirname(stateFile), "aws-mcp.json");
}

function readStored() {
  try {
    const parsed = JSON.parse(fs.readFileSync(awsMcpTokenFile(), "utf8"));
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

function rememberExpiredLogin(record, detail) {
  const previousToken = record?.accessToken || "";
  writeRecord({
    version: 1,
    region: record?.region || awsMcpRegion(),
    url: record?.url || awsMcpUrl(record?.region),
    loginExpired: true,
    expiredAt: new Date().toISOString(),
    clientId: record?.clientId || "",
  });
  if (previousToken && process.env.AWS_MCP_ACCESS_TOKEN === previousToken) {
    delete process.env.AWS_MCP_ACCESS_TOKEN;
    delete process.env.AWS_MCP_URL;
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
  const file = awsMcpTokenFile();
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

function applyRecord(record) {
  if (!record?.accessToken) return;
  process.env.AWS_MCP_ACCESS_TOKEN = record.accessToken;
  process.env.AWS_MCP_URL = record.url || awsMcpUrl(record.region);
}

export function loadAwsMcpAuth() {
  const record = readRecord();
  if (record && !process.env.AWS_MCP_ACCESS_TOKEN) applyRecord(record);
  return { configured: Boolean(activeToken()) };
}

function activeToken() {
  return process.env.AWS_MCP_ACCESS_TOKEN || readRecord()?.accessToken || "";
}

function expiresAtMs(record) {
  const ms = Date.parse(record?.expiresAt || "");
  return Number.isFinite(ms) ? ms : 0;
}

function tokenIsCurrent(record, now = Date.now()) {
  if (!record?.accessToken) return false;
  const expires = expiresAtMs(record);
  if (!expires) return true;
  return expires - 60_000 > now;
}

export function assessAwsMcpTools(tools = []) {
  const names = tools.map((tool) => tool?.name).filter((name) => typeof name === "string" && name.length > 0);
  const codeMode = names.includes("aws___run_script") && names.length > 0 && names.length <= 12;
  return {
    codeMode,
    tools: names,
    detail: codeMode
      ? "Code mode: aws___run_script, with documentation and skill tools."
      : "AWS MCP is not in code mode. Expected aws___run_script, not one tool per API call.",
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

function expiryLabel(expiresAt) {
  const ms = Date.parse(expiresAt || "");
  if (!Number.isFinite(ms)) return "Short-lived token saved.";
  if (ms <= Date.now()) return "Short-lived token expired.";
  return `Short-lived token expires ${new Date(ms).toISOString().slice(0, 16)} UTC.`;
}

export function awsMcpPublicStatus() {
  const stored = readStored();
  const record = stored?.accessToken ? stored : null;
  const configured = Boolean(activeToken());
  const region = stored?.region || record?.region || awsMcpRegion();
  const url = stored?.url || record?.url || process.env.AWS_MCP_URL || awsMcpUrl(region);
  if (stored?.loginExpired && !record) {
    return {
      url,
      region,
      mode: "code",
      status: "auth_error",
      auth: "Login expired",
      login: "expired",
      detail: "AWS login expired. Sign in again.",
      tools: ["aws___run_script"],
      expiresAt: stored.expiredAt || null,
      checkedAt: lastProbe?.checkedAt || null,
    };
  }
  if (!configured) {
    return {
      url,
      region,
      mode: "code",
      status: "unconfigured",
      auth: "Not signed in",
      login: "signed_out",
      detail: "Code mode uses aws___run_script. Sign in with AWS, or paste a short-lived bearer token.",
      tools: ["aws___run_script"],
      expiresAt: null,
      checkedAt: null,
    };
  }
  const expired = record?.expiresAt && !tokenIsCurrent(record) && !record.refreshToken;
  if (expired) {
    return {
      url,
      region,
      mode: "code",
      status: "auth_error",
      auth: "Login expired",
      login: "expired",
      detail: "AWS login expired. Sign in again or paste a new short-lived token.",
      tools: lastProbe?.tools || ["aws___run_script"],
      expiresAt: record.expiresAt,
      checkedAt: lastProbe?.checkedAt || null,
    };
  }
  if (!lastProbe) {
    return {
      url,
      region,
      mode: "code",
      status: "saved",
      auth: "Short-lived token saved",
      detail: `${expiryLabel(record?.expiresAt)} Check the connection to confirm code mode.`,
      login: "ok",
      tools: ["aws___run_script"],
      expiresAt: record?.expiresAt || null,
      checkedAt: null,
    };
  }
  return {
    url,
    region,
    mode: "code",
    status: lastProbe.ok && lastProbe.codeMode ? "connected" : "auth_error",
    auth: "Short-lived token saved",
    login: lastProbe.ok || !/expired|rejected|sign in again|session ended|invalid token|authentication failed/i.test(lastProbe.detail || "") ? "ok" : "expired",
    detail: `${lastProbe.detail} ${expiryLabel(record?.expiresAt)}`.trim(),
    tools: lastProbe.tools,
    expiresAt: record?.expiresAt || null,
    checkedAt: lastProbe.checkedAt,
  };
}

async function mcpCall(url, token, method, params, sessionId, fetchImpl) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const response = await fetchImpl(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await response.text();
  return {
    status: response.status,
    sessionId: response.headers.get("mcp-session-id") || sessionId || "",
    messages: parseMcpMessages(text),
    body: text,
  };
}

function rejected(result) {
  if (!result) return true;
  if (result.status === 401 || result.status === 403) return true;
  return /authentication failed|expired token|invalid token|unable to verify/i.test(result.body || "");
}

export async function probeAwsMcp(token = activeToken(), { fetchImpl = fetch, region = awsMcpRegion() } = {}) {
  const checkedAt = new Date().toISOString();
  const url = awsMcpUrl(region);
  if (!token) {
    lastProbe = { ok: false, codeMode: false, tools: [], detail: "Not signed in.", checkedAt };
    return lastProbe;
  }
  try {
    const initialized = await mcpCall(
      url,
      token,
      "initialize",
      { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "verifyx-factory", version: "0.1.0" } },
      "",
      fetchImpl,
    );
    if (rejected(initialized)) {
      lastProbe = { ok: false, codeMode: false, tools: [], detail: "AWS rejected the short-lived token.", checkedAt };
      return lastProbe;
    }
    const listed = await mcpCall(url, token, "tools/list", {}, initialized.sessionId, fetchImpl);
    const listedMessage = listed.messages.find((entry) => Array.isArray(entry?.result?.tools)) || listed.messages[0];
    const assessment = assessAwsMcpTools(listedMessage?.result?.tools || []);
    if (!assessment.codeMode) {
      lastProbe = { ok: false, ...assessment, checkedAt };
      return lastProbe;
    }
    const called = await mcpCall(
      url,
      token,
      "tools/call",
      { name: "aws___run_script", arguments: { code: "print('ok')" } },
      initialized.sessionId,
      fetchImpl,
    );
    if (rejected(called)) {
      lastProbe = { ok: false, ...assessment, detail: "AWS rejected the short-lived token.", checkedAt };
      return lastProbe;
    }
    lastProbe = { ok: true, ...assessment, checkedAt };
    return lastProbe;
  } catch (error) {
    lastProbe = {
      ok: false,
      codeMode: false,
      tools: [],
      detail: error instanceof Error ? error.message : "AWS MCP check failed.",
      checkedAt,
    };
    return lastProbe;
  }
}

function rejectLongLivedKey(token) {
  return /^AKIA[A-Z0-9]{16}$/.test(token) || /^ASIA[A-Z0-9]{16}$/.test(token);
}

export async function saveAwsMcpToken(token, options = {}) {
  const cleaned = String(token || "").trim();
  if (rejectLongLivedKey(cleaned)) {
    return { ok: false, error: "Paste the short-lived AWS MCP bearer token, not an access key." };
  }
  if (cleaned.length < 20 || /\s/.test(cleaned)) {
    return { ok: false, error: "Paste a short-lived AWS bearer token or finish the AWS sign-in." };
  }
  const region = awsMcpRegion(options.region || readRecord()?.region);
  const previousProbe = lastProbe;
  const probed = await probeAwsMcp(cleaned, { ...options, region });
  if (!probed.ok || !probed.codeMode) {
    lastProbe = previousProbe;
    return { ok: false, error: probed.detail };
  }
  const previous = readRecord() || {};
  const expiresAt = options.expiresAt || new Date(Date.now() + 55 * 60 * 1000).toISOString();
  const record = {
    version: 1,
    mode: "code",
    region,
    url: awsMcpUrl(region),
    accessToken: cleaned,
    refreshToken: options.refreshToken ?? previous.refreshToken ?? "",
    expiresAt,
    clientId: options.clientId || previous.clientId || "",
    savedAt: new Date().toISOString(),
  };
  writeRecord(record);
  applyRecord(record);
  return { ok: true, mcp: awsMcpPublicStatus() };
}

export function clearAwsMcpToken() {
  const record = readRecord();
  const file = awsMcpTokenFile();
  if (fs.existsSync(file)) fs.unlinkSync(file);
  if (record?.accessToken && process.env.AWS_MCP_ACCESS_TOKEN === record.accessToken) {
    delete process.env.AWS_MCP_ACCESS_TOKEN;
    delete process.env.AWS_MCP_URL;
  }
  lastProbe = null;
  return awsMcpPublicStatus();
}

async function refreshAwsMcpToken(record, fetchImpl) {
  const response = await fetchImpl(`${oauthIssuer(record.region)}/v1/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: record.refreshToken,
      client_id: record.clientId || "",
      resource: record.url || awsMcpUrl(record.region),
    }),
  });
  const payload = await response.json().catch(() => ({}));
  const accessToken = payload.access_token || payload.accessToken || "";
  if (!response.ok || !accessToken) {
    rememberExpiredLogin(record, "AWS login expired. Sign in again.");
    return "";
  }
  const expiresIn = Number(payload.expires_in || payload.expiresIn || 3600);
  const next = {
    ...record,
    accessToken,
    refreshToken: payload.refresh_token || payload.refreshToken || "",
    expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
    savedAt: new Date().toISOString(),
  };
  writeRecord(next);
  applyRecord(next);
  return accessToken;
}

export async function ensureAwsMcpAccessToken({ fetchImpl = fetch } = {}) {
  const record = readRecord();
  if (!record) return activeToken();
  if (tokenIsCurrent(record)) {
    applyRecord(record);
    return record.accessToken;
  }
  if (!record.refreshToken) {
    if (process.env.AWS_MCP_ACCESS_TOKEN === record.accessToken) delete process.env.AWS_MCP_ACCESS_TOKEN;
    return "";
  }
  if (!refreshInFlight) {
    refreshInFlight = refreshAwsMcpToken(record, fetchImpl).finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

function rememberSession(session) {
  oauthSessions.set(session.state, session);
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [key, value] of oauthSessions) {
    if (value.createdAt < cutoff) oauthSessions.delete(key);
  }
}

/** @param {{ redirectUri?: string, region?: string, fetchImpl?: typeof fetch }} [options] */
export async function startAwsMcpOAuth({ redirectUri, region, fetchImpl = fetch } = {}) {
  if (!redirectUri || !/^https?:\/\//.test(redirectUri)) {
    return { ok: false, error: "AWS sign-in needs an http(s) callback URL." };
  }
  const selected = awsMcpRegion(region);
  const issuer = oauthIssuer(selected);
  const registered = await fetchImpl(`${issuer}/v1/register`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: "VerifyX Factory",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  const client = await registered.json().catch(() => ({}));
  if (!registered.ok || !client.client_id) {
    return { ok: false, error: client.error_description || client.error || "AWS did not register the factory sign-in." };
  }
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = crypto.randomBytes(24).toString("base64url");
  rememberSession({ state, verifier, redirectUri, clientId: client.client_id, region: selected, createdAt: Date.now() });
  const url = new URL(`${issuer}/v1/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", client.client_id);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("resource", awsMcpUrl(selected));
  return { ok: true, url: url.toString() };
}

/** @param {{ code?: string, state?: string, fetchImpl?: typeof fetch }} [options] */
export async function completeAwsMcpOAuth({ code, state, fetchImpl = fetch } = {}) {
  const session = oauthSessions.get(String(state || ""));
  if (!session || !code) {
    return { ok: false, error: "This AWS sign-in expired. Start it again from Skills & MCP." };
  }
  oauthSessions.delete(session.state);
  const response = await fetchImpl(`${oauthIssuer(session.region)}/v1/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: String(code),
      redirect_uri: session.redirectUri,
      client_id: session.clientId,
      code_verifier: session.verifier,
      resource: awsMcpUrl(session.region),
    }),
  });
  const payload = await response.json().catch(() => ({}));
  const accessToken = payload.access_token || payload.accessToken || "";
  if (!response.ok || !accessToken) {
    return { ok: false, error: payload.error_description || payload.error || "AWS did not return a token." };
  }
  const expiresIn = Number(payload.expires_in || payload.expiresIn || 3600);
  return saveAwsMcpToken(accessToken, {
    fetchImpl,
    region: session.region,
    refreshToken: payload.refresh_token || payload.refreshToken || "",
    expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
    clientId: session.clientId,
  });
}

export function awsOAuthRedirectUri(requestUrl, forwardedProto, forwardedHost) {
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
  return `${proto}://${host}/oauth/aws/callback`;
}
