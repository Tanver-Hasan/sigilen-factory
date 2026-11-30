import assert from "node:assert/strict";
import test from "node:test";
import { negotiateContract } from "../src/contract.mjs";

const criteria = [{ id: "C1", text: "Tenant A cannot list B's users" }, { id: "C2", text: "Expired tokens get 401" }];
const plan = (suffix = "") => ({ items: [{ id: "C1", change: `scope the query${suffix}`, verify: "tenant-isolation.test.ts" }, { id: "C2", change: "check exp", verify: "expired-token test asserts 401" }] });

test("sprint contract: approved as proposed, revised once after objections, or skipped when the plan is incomplete", async () => {
  const prompts = [];
  const approved = await negotiateContract({ criteria, issueText: "Issue", propose: async (p) => (prompts.push(p), plan()), review: async () => ({ approved: true }) });
  assert.equal(approved.status, "approved");
  assert.match(approved.markdown, /Status: approved\n- C1: scope the query\n {2}- Verify: tenant-isolation\.test\.ts/);
  assert.match(prompts[0], /Do not edit files[\s\S]*- C1: Tenant A cannot list B's users/);

  let calls = 0;
  const revised = await negotiateContract({ criteria, issueText: "Issue", propose: async (p) => (calls++, p.includes("rejected your previous plan") ? plan(" with tenantScopedDatabase") : plan()), review: async () => ({ approved: false, objections: ["C1 does not say how cross-tenant access is tested"] }) });
  assert.equal(calls, 2);
  assert.equal(revised.status, "revised");
  assert.match(revised.markdown, /scope the query with tenantScopedDatabase[\s\S]*Reviewer objections addressed:\n- C1 does not say how/);

  assert.equal(await negotiateContract({ criteria, issueText: "Issue", propose: async () => ({ items: [{ id: "C1", change: "x", verify: "" }] }), review: async () => ({ approved: true }) }), null, "an incomplete plan is skipped");
  const unreviewed = await negotiateContract({ criteria, issueText: "Issue", propose: async () => plan(), review: async () => { throw new Error("no reviewer free"); } });
  assert.equal(unreviewed.status, "unreviewed");
});
