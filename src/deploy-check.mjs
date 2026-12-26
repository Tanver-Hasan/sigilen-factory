import { runCmd } from "./exec.mjs";

/**
 * Canonical Sigilen production Worker catalog (mirrors Sigilen/ARCHITECTURE.md).
 * Public hosts use sigilen.com / hq.sigilen.com, while deployed Cloudflare Worker script names
 * retain the `verifyx-*` prefix per environments/production.json (`name_prefix: "verifyx"`).
 */
export const SIGILEN_SERVICES = {
  "platform-idp": {
    worker: "verifyx-hq-auth",
    origin: "https://accounts.hq.sigilen.com",
    probes: [
      { path: "/.well-known/openid-configuration", kind: "oidc" },
      { path: "/.well-known/jwks.json", kind: "jwks" },
    ],
  },
  "hq-cp": {
    worker: "verifyx-hq-cp",
    origin: "https://api.hq.sigilen.com",
    probes: [{ path: "/openapi.json", kind: "http", allowStatuses: [200] }],
  },
  "hq-console": {
    worker: "verifyx-hq-console",
    origin: "https://console.hq.sigilen.com",
    probes: [{ path: "/", kind: "http", allowStatuses: [200] }],
  },
  "customer-cp": {
    worker: "verifyx-customer-cp",
    origin: "https://api.sigilen.com",
    // The control plane has no /health route; its OpenAPI document is served by the Worker itself.
    probes: [{ path: "/openapi.json", kind: "http", allowStatuses: [200] }],
  },
  "customer-console": {
    worker: "verifyx-customer-console",
    origin: "https://console.sigilen.com",
    probes: [{ path: "/", kind: "http", allowStatuses: [200] }],
  },
  "operator-cp": {
    worker: "verifyx-operator-cp",
    origin: "https://api.ninjapanel.sigilen.com",
    probes: [{ path: "/health", kind: "http", allowStatuses: [200, 204] }],
  },
  "operator-console": {
    worker: "verifyx-operator-console",
    origin: "https://ninjapanel.sigilen.com",
    probes: [{ path: "/", kind: "http", allowStatuses: [200] }],
  },
  docs: {
    worker: "verifyx-docs",
    origin: "https://docs.sigilen.com",
    probes: [{ path: "/", kind: "http", allowStatuses: [200] }],
  },
  "auth-api-docs": {
    worker: "verifyx-auth-api-docs",
    origin: "https://auth.api.docs.sigilen.com",
    probes: [{ path: "/", kind: "http", allowStatuses: [200] }],
  },
  "management-api-docs": {
    worker: "verifyx-management-api-docs",
    origin: "https://management.api.docs.sigilen.com",
    probes: [{ path: "/", kind: "http", allowStatuses: [200] }],
  },
  signer: {
    worker: "verifyx-signer",
    origin: "https://workload.signer.sigilen.com",
    probes: [{ path: "/.well-known/jwks.json", kind: "jwks" }],
  },
  vault: {
    worker: "verifyx-vault",
    origin: "https://workload.sigilen.com",
    probes: [{ path: "/.well-known/jwks.json", kind: "jwks" }],
  },
  www: {
    worker: "verifyx-www",
    origin: "https://sigilen.com",
    probes: [{ path: "/", kind: "http", allowStatuses: [200] }],
  },
  playground: {
    worker: "verifyx-playground",
    origin: "https://playground.sigilen.com",
    probes: [
      { path: "/", kind: "http", allowStatuses: [200] },
      { path: "/cimd/client.json", kind: "json" },
    ],
  },
};

const TENANT_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function resolveServiceSpec({ service, tenant }) {
  if (tenant) {
    if (!TENANT_SLUG_RE.test(tenant)) {
      throw new Error(`Invalid tenant slug "${tenant}". Expected lowercase alphanumeric/hyphens.`);
    }
    return {
      key: `tenant:${tenant}`,
      worker: "verifyx-customer-auth",
      origin: `https://${tenant}.sigilen.com`,
      probes: [
        { path: "/.well-known/openid-configuration", kind: "oidc" },
        { path: "/.well-known/jwks.json", kind: "jwks" },
      ],
    };
  }

  // Own keys only: names like "constructor" must not resolve to Object.prototype members.
  const entry = Object.hasOwn(SIGILEN_SERVICES, String(service)) ? SIGILEN_SERVICES[service] : null;
  if (!entry) {
    throw new Error(
      `Unknown Sigilen service "${service}". Known services: ${Object.keys(SIGILEN_SERVICES).join(", ")}`
    );
  }
  return { key: service, ...entry };
}

export async function runHttpProbe(origin, probe, fetchImpl = fetch) {
  const url = `${origin}${probe.path}`;
  const startedAt = Date.now();
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
      headers: { accept: "application/json, text/html;q=0.9" },
    });
    const durationMs = Date.now() - startedAt;
    const hsts = res.headers.get("strict-transport-security");
    const xcto = res.headers.get("x-content-type-options");
    const allowed = probe.allowStatuses ?? [200];

    if (!allowed.includes(res.status)) {
      return {
        url,
        kind: probe.kind,
        passed: false,
        status: res.status,
        durationMs,
        detail: `Unexpected HTTP status ${res.status} (expected ${allowed.join("/")})`,
      };
    }

    if (probe.kind === "oidc") {
      const json = await res.json();
      const missing = ["issuer", "jwks_uri", "authorization_endpoint", "token_endpoint"].filter(
        (k) => typeof json?.[k] !== "string" || !json[k]
      );
      if (missing.length > 0) {
        return {
          url,
          kind: probe.kind,
          passed: false,
          status: res.status,
          durationMs,
          detail: `OIDC discovery missing fields: ${missing.join(", ")}`,
        };
      }
      return {
        url,
        kind: probe.kind,
        passed: true,
        status: res.status,
        durationMs,
        detail: `issuer=${json.issuer}`,
        securityHeaders: { hsts: Boolean(hsts), xContentTypeOptions: xcto },
      };
    }

    if (probe.kind === "jwks") {
      const json = await res.json();
      const keyCount = Array.isArray(json?.keys) ? json.keys.length : 0;
      if (keyCount === 0) {
        return {
          url,
          kind: probe.kind,
          passed: false,
          status: res.status,
          durationMs,
          detail: "JWKS returned zero keys",
        };
      }
      return {
        url,
        kind: probe.kind,
        passed: true,
        status: res.status,
        durationMs,
        detail: `keys=${keyCount}`,
        securityHeaders: { hsts: Boolean(hsts), xContentTypeOptions: xcto },
      };
    }

    if (probe.kind === "json") {
      const json = await res.json();
      const valid = Boolean(json && typeof json === "object");
      return {
        url,
        kind: probe.kind,
        passed: valid,
        status: res.status,
        durationMs,
        detail: valid ? "valid JSON" : "invalid JSON",
        securityHeaders: { hsts: Boolean(hsts), xContentTypeOptions: xcto },
      };
    }

    return {
      url,
      kind: probe.kind,
      passed: true,
      status: res.status,
      durationMs,
      detail: "OK",
      securityHeaders: { hsts: Boolean(hsts), xContentTypeOptions: xcto },
    };
  } catch (err) {
    return {
      url,
      kind: probe.kind,
      passed: false,
      status: 0,
      durationMs: Date.now() - startedAt,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Optional strictly read-only Cloudflare `cf` CLI check for deployed Worker metadata.
 * Only runs when `CLOUDFLARE_READONLY_API_TOKEN` is set (never uses write tokens).
 */
export async function checkCloudflareWorkerReadOnly(workerName, env = process.env, cmdRunner = runCmd) {
  const token = env.CLOUDFLARE_READONLY_API_TOKEN;
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !accountId) {
    return {
      skipped: true,
      reason: "CLOUDFLARE_READONLY_API_TOKEN or CLOUDFLARE_ACCOUNT_ID not set",
    };
  }

  const cfEnv = {
    ...env,
    CLOUDFLARE_API_TOKEN: token,
    CLOUDFLARE_ACCOUNT_ID: accountId,
  };

  const res = await cmdRunner(
    "cf",
    ["workers", "deployments", "list", "--script-name", workerName, "--account-id", accountId],
    { env: cfEnv, timeoutMs: 30_000 }
  );

  if (res.code !== 0) {
    return {
      skipped: false,
      passed: false,
      worker: workerName,
      detail: (res.stderr || res.stdout || "cf CLI failed").slice(0, 600),
    };
  }

  return {
    skipped: false,
    passed: true,
    worker: workerName,
    detail: res.stdout.slice(0, 1200),
  };
}

/**
 * Validate a deployed Sigilen service end-to-end (live HTTPS probes + optional read-only cf CLI).
 *
 * @param {object} [options]
 * @param {string} [options.service]
 * @param {string | null} [options.tenant]
 * @param {boolean} [options.includeCloudflareApi]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {typeof runCmd} [options.cmdRunner]
 * @param {Record<string, string | undefined>} [options.env]
 */
export async function validateDeployedService({
  service = "platform-idp",
  tenant = null,
  includeCloudflareApi = true,
  fetchImpl = fetch,
  cmdRunner = runCmd,
  env = process.env,
} = {}) {
  const spec = resolveServiceSpec({ service, tenant });
  const probeResults = [];
  for (const probe of spec.probes) {
    probeResults.push(await runHttpProbe(spec.origin, probe, fetchImpl));
  }

  const cloudflareCheck = includeCloudflareApi
    ? await checkCloudflareWorkerReadOnly(spec.worker, env, cmdRunner)
    : { skipped: true, reason: "disabled" };

  const probesPassed = probeResults.every((p) => p.passed);
  const cfPassed = cloudflareCheck.skipped || cloudflareCheck.passed;

  return {
    service: spec.key,
    worker: spec.worker,
    origin: spec.origin,
    verdict: probesPassed && cfPassed ? "PASS" : "FAIL",
    probes: probeResults,
    cloudflare: cloudflareCheck,
    checkedAt: new Date().toISOString(),
  };
}
