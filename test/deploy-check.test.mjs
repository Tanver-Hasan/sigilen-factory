import assert from "node:assert/strict";
import test from "node:test";
import {
  checkCloudflareWorkerReadOnly,
  resolveServiceSpec,
  runHttpProbe,
  validateDeployedService,
} from "../src/deploy-check.mjs";

test("resolveServiceSpec maps VerifyX services and validates tenant slugs", () => {
  const idp = resolveServiceSpec({ service: "platform-idp", tenant: null });
  assert.equal(idp.worker, "verifyx-platform-idp");
  assert.equal(idp.origin, "https://idp.verify.tanver.xyz");

  const tenant = resolveServiceSpec({ service: "platform-idp", tenant: "acme-corp" });
  assert.equal(tenant.worker, "verifyx-customer-auth");
  assert.equal(tenant.origin, "https://acme-corp.verifyx.tanver.xyz");

  assert.throws(() => resolveServiceSpec({ service: "platform-idp", tenant: "../evil" }));
  assert.throws(() => resolveServiceSpec({ service: "unknown-worker", tenant: null }));
});

test("runHttpProbe validates OIDC discovery, JWKS, and fails on missing fields or bad status", async () => {
  const okOidc = await runHttpProbe(
    "https://idp.verify.tanver.xyz",
    { path: "/.well-known/openid-configuration", kind: "oidc" },
    async () =>
      new Response(
        JSON.stringify({
          issuer: "https://idp.verify.tanver.xyz",
          jwks_uri: "https://idp.verify.tanver.xyz/.well-known/jwks.json",
          authorization_endpoint: "https://idp.verify.tanver.xyz/authorize",
          token_endpoint: "https://idp.verify.tanver.xyz/token",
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
    "https://idp.verify.tanver.xyz",
    { path: "/.well-known/jwks.json", kind: "jwks" },
    async () => new Response(JSON.stringify({ keys: [] }), { status: 200 })
  );
  assert.equal(emptyJwks.passed, false);

  const serverErr = await runHttpProbe(
    "https://api.verify.tanver.xyz",
    { path: "/health", kind: "http", allowStatuses: [200] },
    async () => new Response("err", { status: 503 })
  );
  assert.equal(serverErr.passed, false);
});

test("checkCloudflareWorkerReadOnly skips without CLOUDFLARE_READONLY_API_TOKEN and runs cf CLI when set", async () => {
  const skipped = await checkCloudflareWorkerReadOnly("verifyx-platform-idp", {
    CLOUDFLARE_API_TOKEN: "should-never-be-used",
    CLOUDFLARE_ACCOUNT_ID: "acct-1",
  });
  assert.equal(skipped.skipped, true);

  let captured = null;
  const ok = await checkCloudflareWorkerReadOnly(
    "verifyx-platform-idp",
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
  assert.equal(report.worker, "verifyx-customer-cp");
  assert.equal(report.cloudflare.skipped, true);
});
