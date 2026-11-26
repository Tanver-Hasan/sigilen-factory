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
