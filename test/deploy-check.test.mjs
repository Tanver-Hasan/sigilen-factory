import assert from "node:assert/strict";
import test from "node:test";
import {
  checkCloudflareWorkerReadOnly,
  resolveServiceSpec,
  runHttpProbe,
  validateDeployedService,
} from "../src/deploy-check.mjs";

test("resolveServiceSpec maps Sigilen services and validates tenant slugs", () => {
  const idp = resolveServiceSpec({ service: "platform-idp", tenant: null });
  assert.equal(idp.worker, "sigilen-platform-idp");
  assert.equal(idp.origin, "https://idp.sigilen.com");

  const tenant = resolveServiceSpec({ service: "platform-idp", tenant: "acme-corp" });
  assert.equal(tenant.worker, "sigilen-customer-auth");
  assert.equal(tenant.origin, "https://acme-corp.sigilen.com");

  assert.throws(() => resolveServiceSpec({ service: "platform-idp", tenant: "../evil" }));
  assert.throws(() => resolveServiceSpec({ service: "unknown-worker", tenant: null }));
});

test("runHttpProbe validates OIDC discovery, JWKS, and fails on missing fields or bad status", async () => {
  const okOidc = await runHttpProbe(
    "https://idp.sigilen.com",
    { path: "/.well-known/openid-configuration", kind: "oidc" },
    async () =>
      new Response(
        JSON.stringify({
          issuer: "https://idp.sigilen.com",
          jwks_uri: "https://idp.sigilen.com/.well-known/jwks.json",
          authorization_endpoint: "https://idp.sigilen.com/authorize",
          token_endpoint: "https://idp.sigilen.com/token",
        }),
        {
          status: 200,
          headers: {
            "strict-transport-security": "max-age=31536000",
            "x-content-type-options": "nosniff",
          },
        }
      )
  );
  assert.equal(okOidc.passed, true);
  assert.equal(okOidc.securityHeaders.hsts, true);

  const emptyJwks = await runHttpProbe(
    "https://idp.sigilen.com",
    { path: "/.well-known/jwks.json", kind: "jwks" },
    async () => new Response(JSON.stringify({ keys: [] }), { status: 200 })
  );
  assert.equal(emptyJwks.passed, false);

  const serverErr = await runHttpProbe(
    "https://api.sigilen.com",
    { path: "/health", kind: "http", allowStatuses: [200] },
    async () => new Response("err", { status: 503 })
  );
  assert.equal(serverErr.passed, false);
});

test("checkCloudflareWorkerReadOnly skips without CLOUDFLARE_READONLY_API_TOKEN and runs cf CLI when set", async () => {
  const skipped = await checkCloudflareWorkerReadOnly("sigilen-platform-idp", {
    CLOUDFLARE_API_TOKEN: "should-never-be-used",
    CLOUDFLARE_ACCOUNT_ID: "acct-1",
  });
  assert.equal(skipped.skipped, true);

  let captured = null;
  const ok = await checkCloudflareWorkerReadOnly(
    "sigilen-platform-idp",
    {
      CLOUDFLARE_READONLY_API_TOKEN: "cf-ro-token",
      CLOUDFLARE_ACCOUNT_ID: "acct-1",
    },
    async (cmd, args, opts) => {
      captured = { cmd, args, token: opts.env.CLOUDFLARE_API_TOKEN };
      return { code: 0, stdout: '{"result":[]}', stderr: "" };
    }
  );
  assert.equal(ok.passed, true);
  assert.equal(captured.cmd, "cf");
  assert.equal(captured.token, "cf-ro-token");
});

test("validateDeployedService combines HTTP probes and read-only cf check into PASS/FAIL verdict", async () => {
  const report = await validateDeployedService({
    service: "customer-cp",
    env: {},
    fetchImpl: async () => new Response("ok", { status: 200 }),
  });
  assert.equal(report.verdict, "PASS");
  assert.equal(report.worker, "sigilen-customer-cp");
  assert.equal(report.cloudflare.skipped, true);
});
