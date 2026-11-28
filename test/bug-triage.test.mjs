import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { formatTriage, isBugIssue, triageBug } from "../src/bug-triage.mjs";
import { StateStore } from "../src/state.mjs";

const FAKE = `#!/usr/bin/env node
const emit = (o) => process.stdout.write(JSON.stringify({ type: "result", result: "\`\`\`json\\n" + JSON.stringify(o) + "\\n\`\`\`" }) + "\\n");
emit({ repro_steps: ["Create two tenants", "List users as tenant A"], suspected_files: ["packages/server/src/lib/tenant-user-directory.ts"], likely_cause: "raw env.DB insert leaves tenant_id blank", test_to_add: "tenant A cannot list tenant B's user", severity: "high", missing_info: [] });
`;

test("bug triage: bug issues are recognised; the read-only triage answer becomes a block for the issue and the implementer", async () => {
  assert.equal(isBugIssue({ labels: ["bug"], title: "x" }), true);
  assert.equal(isBugIssue({ labels: [{ name: "type:bug" }], title: "x" }), true);
  assert.equal(isBugIssue({ labels: ["enhancement"], title: "[Bug] users missing" }), true);
  assert.equal(isBugIssue({ labels: ["enhancement"], title: "Add orgs" }), false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-triage-"));
  const prevPath = process.env.PATH;
  const state = new StateStore(path.join(dir, "state.json"));
  try {
    fs.mkdirSync(path.join(dir, "bin"));
    fs.writeFileSync(path.join(dir, "bin", "claude"), FAKE, { mode: 0o755 });
    process.env.PATH = `${path.join(dir, "bin")}${path.delimiter}${prevPath}`;
    const config = { runtime: { executionMode: "local", stateFile: path.join(dir, "state.json"), verifierDriver: "claude", verifierFailover: "", implementerDriver: "claude", implementerFailover: "", models: { claude: { high: "opus", standard: "opus", fast: "opus" } } }, budgets: { stepTimeoutMin: 5 } };
    const res = await triageBug({ config, state, logger: null, issue: { number: 9, title: "Users missing", body: "Signed-up users do not appear" }, contextPack: "(none)", worktreePath: dir, baseRepoPath: dir });
    assert.ok(res, "triage parsed");
    assert.match(res.markdown, /### Factory triage[\s\S]*\*\*Severity \(suggested\):\*\* high[\s\S]*1\. Create two tenants[\s\S]*`packages\/server\/src\/lib\/tenant-user-directory\.ts`[\s\S]*Test to add first/);
    assert.equal(formatTriage({}), "### Factory triage");
  } finally {
    process.env.PATH = prevPath;
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
