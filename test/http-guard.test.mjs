import assert from "node:assert/strict";
import test from "node:test";
import { isCrossSiteWrite } from "../src/http-guard.ts";

test("isCrossSiteWrite blocks cross-site browser writes and allows the Control UI and CLI clients", () => {
  const local = { host: "127.0.0.1:3000" };
  assert.equal(isCrossSiteWrite("POST", { ...local, secFetchSite: "cross-site", origin: "https://evil.example" }), true);
  assert.equal(isCrossSiteWrite("DELETE", { ...local, secFetchSite: "same-site", origin: "https://x.tanver.xyz" }), true);
  assert.equal(isCrossSiteWrite("POST", { ...local, origin: "https://evil.example" }), true, "Origin fallback without Sec-Fetch-Site");
  assert.equal(isCrossSiteWrite("POST", { ...local, origin: "null" }), true);

  assert.equal(isCrossSiteWrite("POST", { ...local, secFetchSite: "same-origin", origin: "http://127.0.0.1:3000" }), false);
  assert.equal(isCrossSiteWrite("POST", { ...local, origin: "http://127.0.0.1:3000" }), false);
  assert.equal(
    isCrossSiteWrite("POST", { host: "flue-factory:3000", forwardedHost: "factory.tanver.xyz", origin: "https://factory.tanver.xyz" }),
    false,
    "tunnelled UI keeps working"
  );
  assert.equal(isCrossSiteWrite("POST", local), false, "curl / server-to-server");
  assert.equal(isCrossSiteWrite("GET", { ...local, secFetchSite: "cross-site" }), false, "reads are not writes");
});
