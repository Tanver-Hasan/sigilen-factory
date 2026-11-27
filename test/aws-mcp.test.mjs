import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assessAwsMcpTools,
  awsMcpPublicStatus,
  clearAwsMcpToken,
  ensureAwsMcpAccessToken,
  saveAwsMcpToken,
  startAwsMcpOAuth,
} from "../src/aws-mcp.mjs";
import { buildWorkerAuthEnv } from "../src/drivers/sandbox.mjs";

const CODE_MODE_TOOLS = [
  "aws___search_documentation",
  "aws___read_documentation",
  "aws___run_script",
  "aws___list_regions",
].map((name) => ({ name }));

function mcpFetch() {
  return async (_url, options) => {
    const body = JSON.parse(String(options.body));
    if (body.method === "initialize") {
      return {
        status: 200,
        headers: { get: () => "session-1" },
        text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26" } }),
      };
    }
    if (body.method === "tools/list") {
      return {
        status: 200,
        headers: { get: () => "session-1" },
        text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: CODE_MODE_TOOLS } }),
      };
    }
    return {
      status: 200,
      headers: { get: () => "session-1" },
      text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "ok" }] } }),
    };
  };
}

test("AWS code mode requires aws___run_script and a small tool list", () => {
  assert.equal(assessAwsMcpTools(CODE_MODE_TOOLS).codeMode, true);
  const expanded = Array.from({ length: 20 }, (_, index) => ({ name: index === 0 ? "aws___run_script" : `op_${index}` }));
  assert.equal(assessAwsMcpTools(expanded).codeMode, false);
});

test("a long-lived access key is refused", async () => {
  const saved = await saveAwsMcpToken("AKIAIOSFODNN7EXAMPLE");
  assert.equal(saved.ok, false);
});

test("a short-lived token is saved only after code mode is confirmed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aws-mcp-"));
  const previousFile = process.env.FACTORY_AWS_MCP_FILE;
  const previousToken = process.env.AWS_MCP_ACCESS_TOKEN;
  process.env.FACTORY_AWS_MCP_FILE = path.join(dir, "aws-mcp.json");
  delete process.env.AWS_MCP_ACCESS_TOKEN;
  const token = "aws-short-lived-bearer-token-0123456789";
  try {
    const saved = await saveAwsMcpToken(token, { fetchImpl: mcpFetch(), region: "us-east-1" });
    assert.equal(saved.ok, true);
    const status = awsMcpPublicStatus();
    assert.equal(status.status, "connected");
    assert.equal(status.mode, "code");
    assert.equal(JSON.stringify(status).includes(token), false);
    assert.ok(status.expiresAt);
    const stored = JSON.parse(fs.readFileSync(process.env.FACTORY_AWS_MCP_FILE, "utf8"));
    assert.equal(stored.accessToken, token);
    const auth = buildWorkerAuthEnv({ AWS_MCP_ACCESS_TOKEN: token, AWS_MCP_URL: stored.url });
    assert.ok(auth.args.includes("AWS_MCP_ACCESS_TOKEN"));
    assert.equal(auth.env.AWS_MCP_ACCESS_TOKEN, token);
    clearAwsMcpToken();
    assert.equal(awsMcpPublicStatus().status, "unconfigured");
  } finally {
    if (previousFile === undefined) delete process.env.FACTORY_AWS_MCP_FILE;
    else process.env.FACTORY_AWS_MCP_FILE = previousFile;
    if (previousToken === undefined) delete process.env.AWS_MCP_ACCESS_TOKEN;
    else process.env.AWS_MCP_ACCESS_TOKEN = previousToken;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an expired short-lived token is refreshed once and the old refresh token is replaced", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aws-mcp-refresh-"));
  const previousFile = process.env.FACTORY_AWS_MCP_FILE;
  const previousToken = process.env.AWS_MCP_ACCESS_TOKEN;
  process.env.FACTORY_AWS_MCP_FILE = path.join(dir, "aws-mcp.json");
  delete process.env.AWS_MCP_ACCESS_TOKEN;
  fs.writeFileSync(
    process.env.FACTORY_AWS_MCP_FILE,
    JSON.stringify({
      version: 1,
      mode: "code",
      region: "us-east-1",
      url: "https://aws-mcp.us-east-1.api.aws/mcp",
      accessToken: "expired-access-token-0123456789",
      refreshToken: "refresh-once",
      expiresAt: "2020-01-01T00:00:00.000Z",
      clientId: "factory-client",
    }),
  );
  try {
    const next = await ensureAwsMcpAccessToken({
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ access_token: "fresh-access-token-0123456789", refresh_token: "refresh-next", expires_in: 3600 }),
      }),
    });
    assert.equal(next, "fresh-access-token-0123456789");
    const stored = JSON.parse(fs.readFileSync(process.env.FACTORY_AWS_MCP_FILE, "utf8"));
    assert.equal(stored.refreshToken, "refresh-next");
    assert.equal(stored.accessToken, next);
    assert.equal(process.env.AWS_MCP_ACCESS_TOKEN, next);
  } finally {
    clearAwsMcpToken();
    if (previousFile === undefined) delete process.env.FACTORY_AWS_MCP_FILE;
    else process.env.FACTORY_AWS_MCP_FILE = previousFile;
    if (previousToken === undefined) delete process.env.AWS_MCP_ACCESS_TOKEN;
    else process.env.AWS_MCP_ACCESS_TOKEN = previousToken;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed AWS refresh keeps the login expired for the side prompt", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aws-mcp-expired-"));
  const previousFile = process.env.FACTORY_AWS_MCP_FILE;
  const previousToken = process.env.AWS_MCP_ACCESS_TOKEN;
  process.env.FACTORY_AWS_MCP_FILE = path.join(dir, "aws-mcp.json");
  delete process.env.AWS_MCP_ACCESS_TOKEN;
  fs.writeFileSync(
    process.env.FACTORY_AWS_MCP_FILE,
    JSON.stringify({
      version: 1,
      region: "us-east-1",
      url: "https://aws-mcp.us-east-1.api.aws/mcp",
      accessToken: "expired-access-token-0123456789",
      refreshToken: "refresh-dead",
      expiresAt: "2020-01-01T00:00:00.000Z",
      clientId: "factory-client",
    }),
  );
  try {
    const next = await ensureAwsMcpAccessToken({
      fetchImpl: async () => ({ ok: false, json: async () => ({ error: "invalid_grant" }) }),
    });
    assert.equal(next, "");
    const status = awsMcpPublicStatus();
    assert.equal(status.login, "expired");
    assert.equal(status.status, "auth_error");
    assert.equal(JSON.stringify(status).includes("expired-access-token"), false);
  } finally {
    clearAwsMcpToken();
    if (previousFile === undefined) delete process.env.FACTORY_AWS_MCP_FILE;
    else process.env.FACTORY_AWS_MCP_FILE = previousFile;
    if (previousToken === undefined) delete process.env.AWS_MCP_ACCESS_TOKEN;
    else process.env.AWS_MCP_ACCESS_TOKEN = previousToken;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AWS sign-in starts against the regional Sign-in issuer", async () => {
  const started = await startAwsMcpOAuth({
    redirectUri: "http://127.0.0.1:3000/oauth/aws/callback",
    region: "eu-west-1",
    fetchImpl: async () => ({ ok: true, json: async () => ({ client_id: "factory-client" }) }),
  });
  assert.equal(started.ok, true);
  const url = new URL(started.url);
  assert.equal(url.origin, "https://eu-west-1.oauth.signin.aws");
  assert.equal(url.pathname, "/v1/authorize");
  assert.equal(url.searchParams.get("resource"), "https://aws-mcp.eu-west-1.api.aws/mcp");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
});
