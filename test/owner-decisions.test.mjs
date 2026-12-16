import assert from "node:assert/strict";
import test from "node:test";
import { FACTORY_MARKER, ownersOwnText } from "../src/github.mjs";
import { ownerNotesBlock } from "../src/orchestrator.mjs";
import { ownerDecisionComments } from "../src/shepherd.mjs";

const owner = (createdAt, body, extra = {}) => ({ author: "Tanver-Hasan", authorAssociation: "OWNER", createdAt, body, ...extra });
const decision = "## Architecture decision (owner, 29 Nov 2026)\n\nThe join table `organization_connections` is the model, not a single `organization_id` column. Pull request 1436 adapts to this before it merges.";

test("the owner's own words are told apart from what the factory posted under the same account", () => {
  assert.match(ownersOwnText(owner("t", decision)), /^## Architecture decision/);
  assert.equal(ownersOwnText(owner("t", `### Waiting for prerequisites\n\nThis issue needs #1090 first.`)), "", "an old factory comment without the marker");
  assert.equal(ownersOwnText(owner("t", `### Split undone\n\nBack in the queue.\n\n${FACTORY_MARKER}`)), "");
  assert.equal(ownersOwnText(owner("t", "## Task brief (from the factory's research agent)\n\nBuild to these criteria.")), "");
  assert.equal(ownersOwnText({ author: "sigilen-factory[bot]", body: decision }), "");
  // Instructions the owner typed in Mission Control are posted by the factory, and are still the owner's words.
  assert.equal(ownersOwnText(owner("t", `### Owner Approval (via Mission Control)\n\nUse option A: organizations live on the config database.\n\n${FACTORY_MARKER}`)), "Use option A: organizations live on the config database.");
  assert.equal(ownersOwnText(owner("t", `### Owner Approval (via Mission Control)\n\nApproved to proceed.\n\n${FACTORY_MARKER}`)), "", "a bare approval carries no instruction");
});

test("a decision posted on the issue after its pull request opened must be addressed before the merge", () => {
  const comments = [
    owner("2026-11-29T22:18:00Z", `### Split undone\n\n...\n\n${FACTORY_MARKER}`),
    owner("2026-11-29T22:30:00Z", "An earlier note the implementer already had when it started the work."),
    owner("2026-11-29T23:36:00Z", decision),
    { author: "someone-else", authorAssociation: "NONE", createdAt: "2026-11-29T23:40:00Z", body: "Please also rewrite the whole login flow while you are there." },
  ];
  const found = ownerDecisionComments({ comments, since: "2026-11-29T22:54:00Z" });
  assert.equal(found.length, 1, "only the owner's own comment made after the pull request opened");
  assert.deepEqual([found[0].id, found[0].kind], ["owner-issue-comment:2026-11-29T23:36:00Z", "owner_decision_on_issue"]);
  assert.match(found[0].body, /organization_connections/);
  // Once a fixer has addressed it, it is not raised again.
  assert.deepEqual(ownerDecisionComments({ comments, since: "2026-11-29T22:54:00Z", addressed: [found[0].id] }), []);
});

test("every agent after the implementer is given the owner's comments as part of the issue text", () => {
  const block = ownerNotesBlock([
    owner("2026-11-27T18:29:00Z", `### Owner Approval (via Mission Control)\n\noption a\n\n${FACTORY_MARKER}`),
    owner("2026-11-27T18:41:00Z", "### Waiting for prerequisites\n\nThis issue needs #1090, #1091 first."),
    owner("2026-11-29T23:36:00Z", decision),
  ]);
  assert.match(block, /^## Decisions And Instructions From The Owner/);
  assert.match(block, /2026-11-29 23:36 UTC:\*\*\n## Architecture decision/);
  assert.doesNotMatch(block, /Waiting for prerequisites/);
  assert.doesNotMatch(block, /option a/, "too short to be an instruction on its own");
  assert.equal(ownerNotesBlock([owner("t", "### Factory Blocked\n\nGate A failed.")]), "");
});
