const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export interface RequestOriginHeaders {
  origin?: string | null;
  host?: string | null;
  forwardedHost?: string | null;
  secFetchSite?: string | null;
}

/**
 * True for a browser request that would change state on behalf of another site (CSRF).
 * The control API is unauthenticated unless FACTORY_API_TOKEN is set, so without this check any
 * page open in the owner's browser could POST to http://127.0.0.1:3000/api/* (start agents that
 * hold `gh` write access, swap MCP tokens). Browsers send Sec-Fetch-Site and Origin on every
 * cross-origin write, even `no-cors` ones; curl, webhooks, and other non-browser clients send
 * neither and are unaffected.
 */
export function isCrossSiteWrite(method: string, headers: RequestOriginHeaders): boolean {
  if (SAFE_METHODS.has(String(method || "").toUpperCase())) return false;
  const site = String(headers.secFetchSite || "").trim().toLowerCase();
  if (site) return site !== "same-origin" && site !== "none";
  const origin = String(headers.origin || "").trim();
  if (!origin) return false;
  let originHost: string;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return true;
  }
  const servedHosts = [headers.host, headers.forwardedHost]
    .map((h) => String(h || "").split(",")[0].trim().toLowerCase())
    .filter(Boolean);
  return !servedHosts.includes(originHost);
}
