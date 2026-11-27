import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assessCloudflareMcpTools,
  clearCloudflareMcpToken,
  cloudflareMcpPublicStatus,
  ensureCloudflareMcpAccessToken,
  parseMcpMessages,
  saveCloudflareMcpToken,
  startCloudflareMcpOAuth,
} from "../src/cloudflare-mcp.mjs";

test("code mode accepts search and execute and rejects a tool per endpoint", () => {
  const codeMode = assessCloudflareMcpTools([{ name: "search" }, { name: "execute" }, { name: "whoami" }]);
  assert.equal(codeMode.codeMode, true);
  const expanded = assessCloudflareMcpTools(Array.from({ length: 20 }, (_, index) => ({ name: `op_${index}` })));
  assert.equal(expanded.codeMode, false);
});

test("parseMcpMessages reads JSON and SSE data lines", () => {
  assert.equal(parseMcpMessages('{"jsonrpc":"2.0","id":1}').length, 1);
  const sse = parseMcpMessages('event: message\ndata: {"jsonrpc":"2.0","result":{"tools":[]}}\n');
  assert.deepEqual(sse[0].result.tools, []);
});

test("a token is saved only after code mode is confirmed, and the status hides the token", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-mcp-"));
  const previousFile = process.env.FACTORY_CLOUDFLARE_MCP_FILE;
  const previousToken = process.env.CLOUDFLARE_READONLY_API_TOKEN;
  process.env.FACTORY_CLOUDFLARE_MCP_FILE = path.join(dir, "cloudflare-mcp.json");
  delete process.env.CLOUDFLARE_READONLY_API_TOKEN;
  const token = "cf-readonly-token-value-0123456789";
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(String(options.body));
    if (body.method === "initialize") {
      return {
        status: 200,
        headers: { get: () => "session-1" },
        text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26" } }),
      };
    }
    return {
      status: 200,
      headers: { get: () => "session-1" },
      text: async () =>
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { tools: [{ name: "search" }, { name: "execute" }] },
        }),
    };
  };
  try {
    const saved = await saveCloudflareMcpToken(token, { fetchImpl });
    assert.equal(saved.ok, true);
    const status = cloudflareMcpPublicStatus();
    assert.equal(status.status, "connected");
    assert.equal(status.mode, "code");
    assert.equal(JSON.stringify(status).includes(token), false);
    const stored = JSON.parse(fs.readFileSync(process.env.FACTORY_CLOUDFLARE_MCP_FILE, "utf8"));
    assert.equal(stored.accessToken, token);
    assert.equal(stored.mode, "code");
    clearCloudflareMcpToken();
    assert.equal(cloudflareMcpPublicStatus().status, "unconfigured");
    assert.equal(process.env.CLOUDFLARE_READONLY_API_TOKEN, undefined);
  } finally {
    if (previousFile === undefined) delete process.env.FACTORY_CLOUDFLARE_MCP_FILE;
    else process.env.FACTORY_CLOUDFLARE_MCP_FILE = previousFile;
    if (previousToken === undefined) delete process.env.CLOUDFLARE_READONLY_API_TOKEN;
    else process.env.CLOUDFLARE_READONLY_API_TOKEN = previousToken;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an expired Cloudflare token asks for a new login", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-mcp-expired-"));
  const previousFile = process.env.FACTORY_CLOUDFLARE_MCP_FILE;
  const previousToken = process.env.CLOUDFLARE_READONLY_API_TOKEN;
  process.env.FACTORY_CLOUDFLARE_MCP_FILE = path.join(dir, "cloudflare-mcp.json");
  process.env.CLOUDFLARE_READONLY_API_TOKEN = "expired-cloudflare-token-0123456789";
  fs.writeFileSync(
    process.env.FACTORY_CLOUDFLARE_MCP_FILE,
    JSON.stringify({
      version: 1,
      mode: "code",
      accessToken: "expired-cloudflare-token-0123456789",
      expiresAt: "2020-01-01T00:00:00.000Z",
    }),
  );
  try {
    const next = await ensureCloudflareMcpAccessToken({ fetchImpl: async () => ({ ok: false, json: async () => ({}) }) });
    assert.equal(next, "");
    const status = cloudflareMcpPublicStatus();
    assert.equal(status.login, "expired");
    assert.equal(status.status, "auth_error");
    assert.equal(JSON.stringify(status).includes("expired-cloudflare-token"), false);
  } finally {
    clearCloudflareMcpToken();
    if (previousFile === undefined) delete process.env.FACTORY_CLOUDFLARE_MCP_FILE;
    else process.env.FACTORY_CLOUDFLARE_MCP_FILE = previousFile;
    if (previousToken === undefined) delete process.env.CLOUDFLARE_READONLY_API_TOKEN;
    else process.env.CLOUDFLARE_READONLY_API_TOKEN = previousToken;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Cloudflare sign-in starts an OAuth code-mode authorization", async () => {
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({ client_id: "factory-client" }),
  });
  const started = await startCloudflareMcpOAuth({
    redirectUri: "http://127.0.0.1:3000/oauth/cloudflare/callback",
    fetchImpl,
  });
  assert.equal(started.ok, true);
  const url = new URL(started.url);
  assert.equal(url.origin, "https://mcp.cloudflare.com");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("resource"), "https://mcp.cloudflare.com/mcp");
  assert.equal(url.searchParams.get("client_id"), "factory-client");
  assert.equal(url.searchParams.get("scope").includes("workers-scripts.write"), false);
  assert.equal(url.searchParams.get("scope").includes("workers-observability.read"), true);
});
