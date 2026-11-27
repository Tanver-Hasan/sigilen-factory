import { defineMcpConnection } from "@flue/runtime";

/**
 * Cloudflare public Documentation MCP server (zero auth required).
 * Gives agents up-to-date Cloudflare Workers, D1, Durable Objects, WAF, Turnstile, and `cf` CLI docs.
 */
export const cloudflareDocsMcp = defineMcpConnection({
  name: "cloudflare_docs",
  url: "https://docs.mcp.cloudflare.com/mcp",
  optional: true,
});

/**
 * Cloudflare official Code-Mode API MCP server (`https://mcp.cloudflare.com/mcp`).
 * Authenticated strictly with `CLOUDFLARE_READONLY_API_TOKEN` (never a write/deploy token)
 * so agents can inspect deployed Workers, versions, Observability logs, D1 metadata, and WAF rules.
 */
export const cloudflareApiMcp = defineMcpConnection({
  name: "cloudflare_api",
  url: "https://mcp.cloudflare.com/mcp",
  auth: () => process.env.CLOUDFLARE_READONLY_API_TOKEN || "",
  optional: true,
});

/**
 * Official AWS MCP server in code mode (`aws___run_script` plus a fixed helper set).
 * Authenticated with a short-lived bearer token, refreshed from the saved sign-in session.
 */
export const awsApiMcp = defineMcpConnection({
  name: "aws_mcp",
  url: process.env.AWS_MCP_URL || "https://aws-mcp.us-east-1.api.aws/mcp",
  auth: () => process.env.AWS_MCP_ACCESS_TOKEN || "",
  optional: true,
});
