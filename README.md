# verifyx-factory

Autonomous software factory for the VerifyX repositories (`VerifyX`, `verifyx-agentd`, `verifyx-playground`,
`verifyx-www`). It takes GitHub issues from plan to deployed code: research, your decisions, implementation,
verification, security review, pull request, merge, deploy and learning. Coding and review run on your flat-rate CLI
subscriptions (Claude Code, Cursor, Antigravity, Devin) in Docker workers; every long-running flow is a **durable
workflow** (Vercel Workflow SDK on Postgres) that survives restarts; the server and Mission Control run on
**Flue 2.3** (Node, SQLite WAL).

Jump to: [SDLC Design](#sdlc-design-how-the-factory-works) · [Durable workflows](#durable-workflows) ·
[Security](#security) · [Reliability](#reliability) · [Quick start](#quick-start--option-a-docker-desktop-on-windows-powershell)

---

## Architecture

```text
 Mission Control (http://127.0.0.1:3000)   GitHub webhooks (HMAC-SHA256)   Timers (croner)
                │                                   │                          │
                └───────────────────┬───────────────┴──────────────────────────┘
                                    ▼
   Factory server: Hono + Flue 2.3 (src/app.ts)   SQLite: state, per-issue event log, leases, evals
                                    │
   Durable workflows: Vercel Workflow SDK, Postgres World (workflows/*.ts, src/durable.ts)
     ├── issue pipeline   implement → verify & publish            one run per claimed issue
     ├── PR Pilot         a pass every 5 min, or at once on a      one run per open factory PR
     │                    webhook (CI, review, push)
     ├── after merge      deploy follow-up → after-deploy checks   one run per merged issue
     └── owner decision   waits for you; reminders at 1/3/7 days   one run per waiting issue
                                    │
   Docker workers, one per agent run (--cap-drop=ALL, no-new-privileges, optional egress allowlist)
     ├── [rw] implementer / fixer   Claude Code · Cursor · Antigravity · Devin (failover, circuit breakers)
     ├── [rw] Gate A                the repo's own checks, scoped tests + flake check, Semgrep (0 tokens)
     └── [ro] Gate B                independent verifier on another CLI; Gate B-Sec ensemble on sensitive diffs
                                    │
   GitHub: draft PR (CI starts) → Verify / Checks → Cursor Bugbot · Devin Review → merge → deploy workflows
```

### Why This Hybrid Wins
- **All Flue 2.3 harness benefits locally:** SQLite WAL durable conversations, `step.do(...)` crash recovery, verified GitHub webhook ingress, `croner` scheduling, and a live local Web Control UI.
- **No API keys, near-\$0 marginal token spend:** Every model call, including the thin `FactoryDirector` coordinator (`factory-cli/auto`), runs through your flat-rate CLI subscriptions (**Claude Code**, **Cursor**, **Antigravity**, **Devin**) with their OAuth logins, inside Docker or Docker Sandboxes, with automatic rate-limit failover.
- **\$0 compute & CI:** Local Docker / Kubernetes + your existing **VMware Workstation Pro self-hosted runner** (`Verify / Checks`) + **Devin Review / Cursor** PR reviews.
- **Dual execution modes:** Run the full **Flue 2.3 Server + Web UI** (`npm run build && npm start` / Docker Compose / K8s Deployment), OR run the **zero-API-key CLI** (`node src/cli.mjs run --repo VerifyX --epic 541`) anytime.

---

## SDLC Design: how the factory works

Every issue moves through seven stages. Mission Control's **SDLC Design** view shows the same stages live, with the
issues in each one; click a stage for exactly what happens there.

| Stage | What happens | Run by | Safeguards at this stage |
|---|---|---|---|
| **1. Plan** | Read-only research on the codebase (Research & Plan chat), drafts an epic and atomic sub-issues; unclear issues get Auto-Clarify | Flue agent, read-only checkout | Nothing is created on GitHub until you approve the plan |
| **2. Decide** | Issues that need you wait in **Needs you**: decision cards, precomputed suggestions grouped by recommendation, bulk apply, daily digest | **Owner decision** workflow | The factory only acts on your decision; protected CI files need the `tooling` label first |
| **3. Build** | Claim → worktree → implementer → Gate A (checks, scoped tests, flake check, Semgrep) → wiring check → fixer loop → Gate B (independent verifier) → draft PR | **Issue pipeline** workflow | Fixed fix budget, same failure twice stops, messy branches rebuilt from `main`, CLI chosen by its record on these packages |
| **4. Security** | 0-token secret and supply-chain scan, forbidden-file reverts, Gate B-Sec ensemble on sensitive diffs, findings listed on the issue | Inside Build and PR review | Fail closed: any blocker blocks; append-only audit log |
| **5. PR review** | CI runs on the draft while Gate B reviews; then reviews (Cursor Bugbot, Devin Review, people), CI fixes, conflict rebuilds, auto-merge when clean | **PR Pilot** workflow, one per PR | Every fix passes Gate A and Gate B again; never merges with open threads or `needs-owner-approval` |
| **6. Merge & deploy** | Follows the deploy workflows: transient reruns, P0 remediation issue, canary probes, optional rollback, after-deploy checks | **After merge** workflow | A merge with no deploy frees its slot in 15 minutes; stuck stages alert |
| **7. Learn** | Evals per run, lessons from failures, rule proposals you approve, CLI routing by results, nightly end-to-end check, weekly report | Timers and evals | Rules apply only after you approve them |

## Durable workflows

Each long-running flow is a durable workflow (`workflows/*.ts`, `"use workflow"` / `"use step"`). Each step's
result is stored in Postgres before the next step runs, so after a crash, restart or deploy a run continues where it
was; finished steps never run again. Every run has a start token, so there is never a second run for the same
issue or PR. Runs are listed in **Build → Durable runs** (status, cancel) and in `npm run workflow:web`.

**On by default.** `docker compose up -d` also starts `workflow-postgres`; the factory waits until it accepts
connections, creates its tables and starts the worker. If the engine cannot start, pipelines run directly (as
before), it retries every 5 minutes and switches over by itself, and you get an alert after 15 minutes.
`FACTORY_DURABLE_WORKFLOWS=false` turns durable workflows off.

### Issue pipeline (`workflows/issue-pipeline.ts`)
- **Starts:** when the scheduler (or Run Next, or a deploy fix) claims an issue; carries the scheduler's CLI choice.
- **Step 1, implement:** claim, worktree (a pre-warmed checkout of `main` when one is ready), implementer run. It ends
  once the implementation is recorded: the worktree is kept and a checkpoint saved.
- **Step 2, verify and publish:** resumes at Gate A from that worktree, then the fixer loop, Gate B and the PR.
- **If something fails:** a crash re-runs only the current step, once, resuming from the latest checkpoint; a finished
  implementation is never repeated. The same failure twice, or 8 failures in total, stops the issue with one summary in
  **Needs you**.

### PR Pilot (`workflows/pr-pilot.ts`)
- **Starts:** for every open factory PR (within 10 minutes; `POST /api/durable/decisions/sync` starts them now).
- **Each pass:** PR Pilot's logic for this PR only: CI failures fixed, review threads answered and resolved, conflicts
  rebuilt on the latest `main`, auto-merge when the merge policy allows it. Every code fix passes Gate A and Gate B again.
- **Waits:** 5 minutes between passes, or wakes at once when GitHub reports CI finished, a review or a push for the PR.
- **Ends:** when the PR is merged (the after-merge run takes over) or closed. After 7 days without change it hands
  the PR back to the regular pass.

### After merge (`workflows/after-merge.ts`)
- **Starts:** for every merged factory PR.
- **Each check:** follows the deploy workflows for the merge: a transient failure is re-run once; a code, config or
  migration failure files a P0 remediation issue with the runner logs; an auth or quota failure pauses with an
  alert; on success it runs the live canary probes and posts the "Deployment Verified" comment.
- **Waits:** 2 minutes between checks, or wakes at once when a deploy workflow run finishes.
- **No deploy at all** (path-filtered deploys): marked `deploy_skipped` after 15 minutes
  (`FACTORY_NO_DEPLOY_RELEASE_MIN`), freeing its work-in-progress slot. A deploy that started but never finished waits
  up to `FACTORY_DEPLOY_WAIT_TIMEOUT_MIN` (180) and is then marked unverified.
- **Then:** sleeps until the after-deploy checks are due and runs them; alerts if there is no result after 12 hours.

### Owner decision (`workflows/owner-decision.ts`)
- **Starts:** for every issue waiting for you (`needs-owner-approval` or blocked).
- **Waits:** for your action in Mission Control (approve, defer, park, close, retry), recorded as a decision on the
  issue's timeline. Reminders are recorded after 1 and 3 days; after 7 days you also get an alert.
- **Ends:** the moment you act.

### Setup: the workflow database password
`WORKFLOW_DB_PASSWORD` is a password you choose (not an existing account). Docker uses it for the `world` user in
`workflow-postgres` and builds the factory's connection string from it. It defaults to `world`.
1. Generate one (PowerShell): `[guid]::NewGuid().ToString("N")`
2. Add it to the factory's `.env`: `WORKFLOW_DB_PASSWORD=<value>`
3. Start compose with that file: `docker compose --env-file .env -f docker/docker-compose.yml up -d` (the
   self-update script already does this).

Postgres sets the password only when it first creates its volume. If `workflow-postgres` already ran with another
password, recreate the volume once (it only holds durable-run records, not the factory's own data):
```
docker compose --env-file .env -f docker/docker-compose.yml rm -sf workflow-postgres
docker volume rm docker_verifyx-factory-workflow-db
docker compose --env-file .env -f docker/docker-compose.yml up -d
```

### How it is built (no Nitro)
`npm run build` runs the SDK's standalone `workflow build` (it generates `.well-known/workflow/v1/flow.mjs` and
`webhook.mjs`), then Vite with `@workflow/rollup`'s transform; the Hono app mounts those handlers (`src/durable.ts`).
The workflow routes have no authentication of their own, so requests that came through the tunnel or a proxy are
refused. A CLI agent run is a process, not a stored conversation, so it cannot be re-attached after a crash; the
checkpoint the next attempt resumes from plays that role.

### How each step is made durable (the factory's step runtime)
No durable engine resumes a running agent CLI process (Temporal, Restate, DBOS, Cloudflare Workflows and the Workflow
SDK all re-run the step that was in flight), so the factory adds an agent-step layer on top of the Workflow SDK:

| Learned from | Pattern | Here |
|---|---|---|
| Temporal activities, Cloudflare `step.do` | One step per stage, per-step retries; transient vs fatal errors | v3 pipeline steps; `RetryableError` for network/5xx/rate limits; `maxRetries` per step |
| Temporal heartbeats with details | A long step saves progress; the retry resumes from it | checkpoints every 5 min and before each stage is recorded; resume from worktree or checkpoint |
| DBOS / Restate journals | A finished step never runs again | step results in Postgres; Gate A/B results sealed to a content hash |
| Cloudflare "check before act", Restate `ctx.run` | Side effects safe to repeat | comments deduplicated across restarts; PRs reused; labels idempotent |
| Restate virtual objects, DBOS workflow IDs | One run per key | start tokens per issue / PR; per-issue leases |
| Temporal versioning | Code changes never break running runs | `workflows/versions.json` fingerprints; new versions get new names |
| Postgres World 5.8 | A dead process's step is delivered again | lock renewal, `WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS=30` |
| eve / Foreman | Validated handoffs, sealed review input | Gate B verdict schema; review of the exact sealed content |

### Crash recovery and checks
- **Lock renewal (Workflow SDK 5.8):** a running step renews its queue lock every few seconds; if the factory dies
  mid-step, the step is delivered again within about 45 seconds (`WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS`, 30), and
  a long step that is still running is never delivered twice.
- **After a restart** the previous process's queue locks are released, so each interrupted step is delivered again and
  its run continues (durable runs are kept, never cancelled; `FACTORY_DURABLE_CANCEL_ORPHANS=true` is an escape hatch).
  Start-up resume leaves issues a durable run owns to the engine.
- **The issue pipeline (v3)** runs one durable step per stage: implement → Gate A → review → (rework → review)* →
  publish. Every result is sealed to the exact content it was produced on (a content hash of the full diff plus the
  runtime): Gate A's result, each Gate B verdict, and the final pass. A crash re-runs only the current step, once, and
  no stage is repeated for the same code (publishing reuses the sealed pass instead of reviewing again). Versions 1
  and 2 stay bundled for runs started before.
- **Steps retry by kind:** network, GitHub 5xx and rate-limit errors back off and retry; every step's start, end and
  failure appear on the issue timeline. Comments are never posted twice, even across a restart.
- **Versioned workflows:** `workflows/versions.json` records each released workflow's structure; a test fails if it
  changes under running runs. Add a new workflow (a V2) instead, keep the old one until its runs drain, then run
  `node scripts/workflow-fingerprints.mjs --write`.
- **`npm run chaos`** (works from PowerShell): starts a self-test run, kills the factory container mid-step, starts it
  again and checks the run finishes with the step started at most twice and finished exactly once.

## Security

Layers, in the order a change meets them:

1. **Identity:** with a GitHub App configured (`FACTORY_GITHUB_APP_CLIENT_ID` or `_ID`, the private key, optional
   installation), the factory acts as `<app>[bot]` with tokens renewed every 45 minutes, so branch rules can keep it
   off `main`. Every factory comment carries a hidden marker, so your comments and the factory's are never confused.
   A missing installation shows in **Needs you**. Autonomous workers get no GitHub token; agents that read GitHub
   (Research & Plan) get a read-only token narrowed to the repository; only the orchestrator pushes, and only to
   `factory/*` branches (never `main` or `master`), enforced in code as well as by branch protection.
2. **Sandbox:** each agent run is a fresh container (`--cap-drop=ALL`, `no-new-privileges`, pids and memory
   limits, non-root). Optional egress allowlist: `docker compose --profile egress up -d`, then
   `FACTORY_WORKER_NETWORK=factory-egress` and `FACTORY_EGRESS_PROXY=http://egress-proxy:8888`.
3. **Untrusted input:** hidden text in issues (a prompt-injection carrier) is stripped before agents see it; an
   issue whose text contains a secret is blocked before any agent sees it; a `factory:queued` label from a webhook only
   starts work when the person who added it may triage the repository.
4. **Deterministic scans (0 tokens):** every diff, and every checkpoint before it leaves the sandbox, is scanned for
   secrets, keys and supply-chain changes (lifecycle scripts, registry or lockfile settings). Forbidden edits to CI
   and agent config files are reverted to `main`; changes that genuinely need them wait for your `tooling` label.
5. **Rules:** Semgrep ("Factory Bugbot") on the lines a change adds; the wiring check sends back new code that
   nothing in production uses; Gate B checks the diff against the project rules.
6. **Gate B-Sec:** on security-sensitive paths (auth, crypto, migrations, Workers config, permissions) Gate B becomes
   a multi-model ensemble with security skills; any blocker blocks (fail closed).
7. **PR reviews:** Cursor Bugbot, Devin Review and people; the PR lists its evidence (each check, the flake check,
   Gate B criteria, the security scan).
8. **Audit and visibility:** security events go to the append-only `/state/audit.jsonl`; blocks list each finding
   with its file and reason; webhooks must carry a valid signature.

## Reliability

- **Durable runs** for every long flow (above), with fallback to direct runs and alerts when the engine is down.
- **CLI failures by kind:** classified from the CLI's structured signals and error output, never the model's answer:
  rate limit (pause until the reset), overload (short, growing pause), credits, login (alert), context window (fail
  over). A text-only limit pauses only on a second strike; a success closes the breaker.
- **CI diagnosis before fixing:** runner or network failures in the CI log are re-run once; a failure that does not
  reproduce locally is re-run as flaky; one that also fails on `main` opens a single P0 issue; only real code failures
  go to the fixer. A Gate B reply without a valid verdict goes to the next verifier.
- **Factory failures don't block:** a CLI that loops is stopped and the issue goes back to the queue for another CLI
  (when one is out of its rate-limit pause), continuing from the saved work with the loop as a hint; only loops on two
  different CLIs block. Deferring an issue also removes `factory:blocked`.
- **Deterministic pre-checks before Gate B** use the fix-retry budget, not Gate B's cycles: the wiring check (test-only
  helpers in production source are reported as "move it next to the tests"; `*.test-support.*` files count as tests)
  and a UI coverage check (acceptance criteria that name console screens or navigation, with no change in the repo's
  `uiPackages`, go back to the fixer; `FACTORY_UI_COVERAGE_CHECK=false` turns it off).
- **Gate B rework is planned, not patched:** after a Gate B rejection, a read-only high-tier reviewer first writes a
  fix plan (root cause, every instance of the same pattern, the design change, the tests that must fail before and
  pass after, what the threat model must say); the fixer follows it on the high tier. A threat-model entry the verifier
  says is not mitigated, but which is marked "mitigated" with no gaps, becomes a finding automatically. When the last
  rework made clear progress (fewer or less serious findings), Gate B gets one extra cycle. If it still fails and the
  plan needs no decision from you, the factory posts the plan on the issue and retries once with it; only findings
  that need your decision (scope, product behaviour, a security trade-off) reach Needs you, with the question stated.
- **Routing by results, with a floor:** model scores count code failures only (a paused CLI does not make another
  look bad), and a CLI that ships under `FACTORY_MIN_SHIP_RATE` (20%) over `FACTORY_MIN_SHIP_RUNS` (15) runs is moved
  to the end of the chain for anything but simple issues.
- **Shorter waits:** the Devin review is awaited at most `FACTORY_REVIEW_WAIT_MAX_MIN` (30) minutes after green CI
  with no open threads (Gate B already reviewed that exact change); large issues (more than 8 acceptance criteria or 3
  packages) ship as a verified core slice with the rest split off as follow-ups.
- **Honest state and safe resumes:** Mission Control shows "waiting to resume" for an active stage with no running
  agent; start-up resume leaves an issue to its durable run while that run is alive; a step delivered again after its
  PR opened returns the PR instead of starting over.
- **Loops stop:** the same failure twice, or 8 failures, stops an issue with one summary for you
  (`FACTORY_SAME_FAILURE_LIMIT`, `FACTORY_ISSUE_ATTEMPT_BUDGET`).
- **Retries start clean:** a branch that differs from `main` by more than `FACTORY_POLLUTED_DIFF_FILES` (150) files is
  rebuilt from `main` (old tip kept as `refs/factory-backup/issue-N`), and the closed draft PR is reopened.
- **Progress is saved:** checkpoints every 5 minutes; the next attempt continues from them.
- **Stuck stages alert:** implementing 120, Gate A 60, Gate B 45, creating the PR 20, PR open 180, merged 60,
  deploying 60 minutes (`FACTORY_STAGE_LIMITS`); stages waiting on a person are not timed.
- **State stays consistent:** a per-issue event log (90 days) behind every timeline, reconciliation of labels every
  10 minutes, leases so no issue is worked twice, idempotent PR creation.
- **Choosing CLIs by results:** the CLI with the best record on an issue's packages becomes its implementer
  (`kind_routing`; `FACTORY_KIND_ROUTING=false` turns it off).
- **Factory checks:** nightly end-to-end run against a sandbox repo (`E2E_SANDBOX_REPO`, `POST /api/e2e/run`),
  regression replay before prompt or model changes (`FACTORY_DRY_RUN`, `npm run eval:replay`), start-up self-test.
- **Host:** containers restart themselves, staged self-updates roll back when unhealthy, daily backups (including the
  workflow database) copied off the machine (`FACTORY_BACKUP_REPO`) and verified weekly.
- **Merge queue:** supported (`"mergeQueue": true`), but GitHub only offers it to organization-owned repositories;
  VerifyX is a personal-account repository, so it stays off. CI already runs on factory drafts (VerifyX #1330).

---

## Skills, evals and self-improvement (learned from Uber's agent-skill work)

Uber runs over 5,000 agent skills and evaluates a million skill runs a month
([How Uber Evals 1 Million Agent Skill Invocations a Month](https://www.uber.com/us/en/blog/optimizing-ubers-agent-skills/)).
The factory applies the parts that fit a single-owner factory:

| Practice | Here |
|---|---|
| **Skills for each station** | `skills/write-acceptance-tests`, `fix-ci`, `resolve-review-threads`, `verifyx-migrations`, `wrangler-config` (plus the existing ones) ship to every CLI through `/opt/factory/skills` in the worker image. Each loads in stages: name and description always, the body when used. The implementer and fixer prompts name them. |
| **Skill linter** | `npm run lint:skills` (and a test): name and a short description, body under 500 lines, numbered steps that each name a command or a check, an error-recovery table ("try again" is not a fix). |
| **Spec first** | The implementer writes one failing test per acceptance criterion first; a deterministic pre-check sends back a change that has criteria and new source code but no test (`FACTORY_TESTS_FIRST_CHECK=false` turns it off). |
| **Papercuts** | An agent that hits a problem with the factory itself (missing tool, wrong instruction, broken command, flaky setup) lists it in `papercuts` in its final JSON. Reports are grouped in `<state>/papercuts.json`; one seen twice appears in Needs you with the suggested fix. `GET /api/papercuts`, `POST /api/papercuts/:id/resolve`. |
| **Failures become test cases** | Every code-caused block is recorded in `<state>/replay-candidates.json` with what the agent tried (tool calls, most repeated command, error lines). `npm run eval:replay -- --include-candidates` replays them. |
| **Less is sometimes more** | `npm run eval:ablate` replays the same issues with the full prompt, without the learned lessons (`FACTORY_DISABLE_LESSONS`) and without the project rules (`FACTORY_DISABLE_PROJECT_RULES`), and compares success rates. |
| **Code over models** | Failing tests, type errors and file:line locations are extracted from check output with plain code and given to the Gate A and CI fixers as "Where to look". |

## Running the factory efficiently (learned from Uber's software factory)

From [Running a Software Factory Efficiently at Uber Scale](https://www.uber.com/us/en/blog/efficient-software-factory/),
[uReview](https://www.uber.com/us/en/blog/ureview/) and [AutoClean](https://www.uber.com/us/en/blog/ai-code-cleanup/):

| Practice | Here |
|---|---|
| **Ground the agent first** | The context pack finds likely files from the issue's own terms (git grep, ranked), their tests, each touched package's AGENTS.md, recent commits, and past blocks on similar work, before the implementer starts. |
| **Mechanical fixes first** | A failed Gate A check whose name matches a repo `autoFix` rule (VerifyX: `format-check` -> `pnpm exec vp fmt`, `lint` -> `pnpm exec vp lint --fix`) is fixed on the changed files without an agent, once, then Gate A runs again. |
| **Trustworthy review** | Gate B drops findings that cite files that do not exist (and passes if nothing serious is left and every criterion passed); `FACTORY_GATE_B_VALIDATE=true` adds a cheap second pass that checks each serious finding against the cited code. Kept/dropped counts per category feed the scorecard. |
| **Benchmark-driven choices** | `npm run eval:benchmark -- --drivers claude,cursor,antigravity` (implementers on the replay set) and `npm run eval:review-benchmark -- --drivers cursor,claude` (reviewers on `evals/review-set.json`: changes with known bugs; precision, recall, F1, noise). |
| **Measure by outcome** | `GET /api/metrics/scorecard`: attempts and fixer runs per shipped issue, first pass, Gate B rejections and misses, finding precision by category, CI first pass, change failure and revert rates, blocks by class. |
| **Find the waste** | `GET /api/metrics/waste?days=7`: loops, full test-suite runs, generated files read, huge outputs, error storms, each with a fix; recurring ones become papercuts. |
| **Visual validation** | Opt-in `uiScreenshots.command` per repo: for UI changes its PNGs go to Gate B, which checks the screens against the criteria. |
| **Cache-friendly prompts, effort by stage** | Prompts put the stable parts first and the issue last; Gate A fixes for lint, format, typecheck and migration numbering use the fast tier, test and threat-model failures the issue's tier. |
| **Bug triage** | Bug issues get repro steps, suspected files, the likely cause and the test to add first (read-only, posted on the issue) before implementing (`FACTORY_BUG_TRIAGE=false` turns it off). |

## Autonomy and safety controls (from Anthropic, OpenAI, Google, Microsoft and AWS guidance)

| Control | What it does |
|---|---|
| **PR fixes are continued, not redone** | A review fix that Gate A or Gate B rejects is saved as a checkpoint tied to the PR head (`factory-checkpoint/issue-N-prfix`) and restored into the next pass, with the agent's own session resumed (Claude) and a note on what is done and what was rejected. A daily budget of PR fixer runs (`FACTORY_PR_FIX_RUNS_PER_DAY`, 6) is not reset by automatic retries; an owner retry gives a fresh budget. |
| **Autonomy policy** (`"autonomy"` per repo) | Owner decisions are recorded by kind of question; after the same answer 3 times in a row (`learnMinAgreeing`), the next one is answered that way. A question unanswered for 72 hours (`decisionTimeoutHours`) is deferred, reversibly (`timeoutAction`). `alwaysAsk` kinds (crypto, dependency, infrastructure, secrets, scope) always wait. Each automatic decision gets an audit comment and is listed in the daily digest. |
| **Egress allow-list** | On by default for new installs: workers reach only `docker/egress-proxy/allowlist` hosts (`FACTORY_WORKER_NETWORK=factory-egress`, `FACTORY_EGRESS_PROXY=http://egress-proxy:8888`). The self-test warns in Needs you when it is off. |
| **Encrypted off-machine backups, tested** | With `FACTORY_BACKUP_REPO` and `FACTORY_BACKUP_KEY`, backups are encrypted (AES-256-GCM) before upload; a weekly restore drill (`FACTORY_RESTORE_DRILL_SCHEDULE`) downloads, decrypts and integrity-checks the newest day. Keep the key off this machine. The self-test warns when backups are missing, unencrypted or untested for 8 days. |
| **Update canary** | After a self-update, the factory is watched for `FACTORY_UPDATE_WATCH_MIN` (120) minutes: health, repeated errors, and `GET /api/metrics/update-canary` (work blocked through the factory's own fault, `FACTORY_UPDATE_CANARY_MAX` = 2). Any of them rolls the update back. |
| **More CLI capacity** | Codex CLI (`codex login`, ChatGPT) and Gemini CLI (`gemini`, Google account) are in the worker image. Sign in once in `worker-shell`, set `FACTORY_EXTRA_DRIVERS=codex,gemini`, and add them to `FACTORY_IMPLEMENTER_FAILOVER` / `FACTORY_VERIFIER_FAILOVER`. |

## Harness practices from Anthropic (contract, criteria status, session routine, calibrated review)

| Practice | What the factory does |
|---|---|
| **Sprint contract** | Before any code, a read-only run proposes per acceptance criterion what will change and how it will be proved; a skeptical reviewer (fast tier) approves or objects once, and the plan is revised. The implementer and Gate B both get the agreed plan. `FACTORY_SPRINT_CONTRACT=false` turns it off. |
| **Criteria status** | The brief's criteria go to `.factory/criteria.json` in the worktree (git-excluded, never pushed). Agents set a criterion to `passing` only with evidence; criterion text cannot be changed. Before Gate B the statuses are read back into state, and Gate B does not run while any criterion lacks passing evidence (`criteria-gate`). `FACTORY_CRITERIA_STATUS=false` turns it off. |
| **Session routine** | Each implementer session starts by reading the criteria, `.factory/progress.md` and `git log`, and running the repo's smoke check (`smokeCommand` in its config); it ends by updating statuses and appending to the progress note, which carries to the next session. |
| **Calibrated Gate B** | The verifier assumes the change is incomplete until the diff and tests show otherwise, applies hard per-criterion thresholds, gets worked examples of correct and false-alarm verdicts, and checks the implementer's criterion claims and the agreed plan. |

## Logs and debugging

Everything needed to find and fix a factory bug is kept on the state volume, so it survives restarts and rebuilds:

- **Factory logs:** every log record (structured JSON, secrets redacted) is also appended to
  `<state>/logs/factory-YYYY-MM-DD.jsonl`, written synchronously so the last lines before a crash are on disk. Kept
  `FACTORY_LOG_RETENTION_DAYS` (14) days; `FACTORY_LOG_DIR` moves them. `docker compose logs` still shows the live stream.
- **Agent output:** the tail of every agent run (stdout, stderr, exit code, why it was stopped) is kept per issue in
  `<state>/logs/agents/<issue>/` (the last 30 runs), so a loop or a bad answer can be read after the fact.
- **Per-issue history:** the issue timeline (`GET /api/issues/:n/timeline`) shows every stage change, durable step
  (start, end, failure, retry), GitHub action and warning.
- **Read them over the API** (behind the same access as Mission Control):
  - `GET /api/logs/history?issue=1157&level=warn&event=gate_b&since=2026-11-28T00:00:00Z&days=2&limit=300`
  - `GET /api/debug/issue/1157`: the issue's state, timeline events, logs and agent output tails in one response.
- **Why runs blocked:** `/api/evals` counts blocks by kind (`blockedByKind`, `blockedByClass`): factory failures
  (loop, paused CLIs, infrastructure) vs code failures (Gate A, wiring, UI coverage, Gate B, security, deploy).
- **Where time goes:** `/api/metrics/lead-time` shows p50/p90 per stage, including CI split into waiting for a
  runner (`ci_queue`) and running (`ci_run`).

## Running on Windows (Docker Desktop)

- **Memory for WSL2:** Docker Desktop runs in WSL2, which caps its memory. Give it enough for the parallel agent
  containers (`FACTORY_CONCURRENCY` × `FACTORY_WORKER_MEMORY`, plus about 2 GB) in `%UserProfile%\.wslconfig`:
  ```ini
  [wsl2]
  memory=24GB
  processors=8
  ```
  then run `wsl --shutdown` and start Docker Desktop again. The factory warns at start-up when Docker has too little.
- **Start on login:** enable "Start Docker Desktop when you sign in" (Docker Desktop settings → General);
  `scripts\install-windows-tasks.ps1` then starts the factory and keeps it updated.
- **Data lives in named volumes** (state, repositories, the workflow database), not Windows folders, so paths, case
  and file permissions behave as on Linux; `.gitattributes` keeps scripts and Docker files on LF line endings.
- **Health:** both containers have health checks; `npm run chaos` verifies crash recovery on your machine.

## Merge Policy (Fail Closed)

**For now every repository runs `auto-all-verified`:** every clean, verified PR merges itself. Each repository's mode is `repos.<name>.mergePolicy.mode` in `config/repos.json` (the global default is `defaults.mergePolicy.mode`); it wins over `FACTORY_MERGE_POLICY`, except `FACTORY_MERGE_POLICY=human-only`, which stops every automatic merge (emergency stop). Every mode first **waits** until `Verify / Checks` is green, the independent verifier (Gate B, with its security layer) passed and no review thread is open; a PR with merge conflicts cannot merge.

- **`auto-verified`:** merges a verified PR unless the issue has a label in `requireHumanLabels`, the diff touches a path in the repo's `highRiskPathPrefixes`, or it exceeds `maxAutoMergeFiles` / `maxAutoMergeLines` (20 / 800). Pair it with gradual deploys and rollback.
- **`auto-low-risk`:** as `auto-verified`, and the issue must also carry a low-risk label (`documentation`, `test`, `chore`) or `priority:P3`.
- **`auto-all-verified` (current, every repo):** merges every verified PR except `needs-owner-approval` issues; labels, paths and size are not checked.
- **`human-only`:** every verified PR parks at `factory:ready-for-review`.

Anything that does not merge parks at `factory:ready-for-review` for your one-click merge while the factory moves on.

**Per repository:** `mergePolicy` in the repo's entry overrides the global policy (for example its own `requireHumanLabels`), and `highRiskPathPrefixes` lists path prefixes plus `**/x` entries that match a path segment anywhere (`**/wrangler` covers `wrangler.toml` and `packages/<pkg>/wrangler.*.toml`; `**/migrations/` covers every migrations folder).

**VerifyX's graduated settings (used when its mode is `auto-verified` again):** a verified change to `packages/server`, `packages/management`, `packages/control-plane` or the threat register merges itself when the issue is not labelled `security`, `priority:P0`, `priority:P1`, `vault`, `signer` or `needs-owner-approval`, and the diff stays within 20 files / 800 lines. A human still merges anything that touches migrations (any `migrations/` folder), `packages/vault`, `packages/signer`, `packages/agent-core`, `packages/agent-gateway`, `infra/`, `.github/`, any Wrangler config, `pnpm-lock.yaml`, `package.json` or the security policy (`SECURITY.md`, `docs/SECURITY.md`).

---

## Quick Start — Option A: Docker Desktop on Windows (PowerShell)

No Docker install inside WSL (and no host Node/`gh` install) is needed. All repos, worktrees, `pnpm` store, SQLite WAL DB, and CLI logins live inside **Docker named volumes** (stored on Docker Desktop's fast internal Linux ext4 filesystem, never slow Windows NTFS).

### 1. Clone & configure `.env` (PowerShell)
```powershell
git clone https://github.com/Tanver-Hasan/verifyx-factory.git C:\dev\verifyx-factory
cd C:\dev\verifyx-factory
Copy-Item .env.example .env
# Edit .env: set GH_TOKEN (no model API keys: every model call uses the CLIs' OAuth logins),
# FACTORY_REPO=VerifyX, and FACTORY_EPIC=541
```

### 2. Build the worker image & authenticate Claude + Cursor once
```powershell
docker compose --env-file .env -f docker/docker-compose.yml --profile setup build worker-shell
docker compose --env-file .env -f docker/docker-compose.yml --profile setup run --rm worker-shell

# Inside the Linux container (saved to the persistent `verifyx-factory-agent-auth` volume):
claude login
agent login
exit
```

### 3. Sync `factory:*` labels & preview the Epic queue (runs inside container)
```powershell
docker compose --env-file .env -f docker/docker-compose.yml build flue-factory

# Preview Epic #541 (100% read-only):
docker compose --env-file .env -f docker/docker-compose.yml run --rm flue-factory `
  node /app/src/cli.mjs plan --repo VerifyX --epic 541

# Create factory:* labels once on VerifyX:
docker compose --env-file .env -f docker/docker-compose.yml run --rm flue-factory `
  node /app/src/cli.mjs labels --repo VerifyX
```

### 4. Start the Flue 2.3 Control Plane + Web UI
```powershell
docker compose --env-file .env -f docker/docker-compose.yml up -d flue-factory

# Open the local Control UI in your browser:
#   http://127.0.0.1:3000
#
# Follow logs:
docker compose --env-file .env -f docker/docker-compose.yml logs -f flue-factory
```

> **Optional WSL tip:** If you ever want `docker` and `kubectl` inside WSL too, enable **Docker Desktop → Settings → Resources → WSL Integration** for your Ubuntu distro.

---

## Quick Start — Option B: Kubernetes (Docker Desktop K8s, PowerShell)

Deploys the rootless **Flue 2.3 Deployment + Service** with persistent PVCs for SQLite WAL, warm repos, pnpm store, and CLI auth (no Docker socket required inside K8s).

```powershell
# 1. Build the unified worker+Flue image locally (Docker Desktop K8s uses this image cache directly)
docker build -f docker/Dockerfile.worker -t verifyx-factory-worker:latest .

# 2. Deploy namespace, PVCs, ConfigMap, Deployment, and Service
kubectl apply -k k8s/

# 3. Create the scoped secrets
kubectl -n verifyx-factory create secret generic verifyx-factory-secrets `
  --from-literal=GH_TOKEN="ghp_your_scoped_token" `
  --from-literal=GITHUB_WEBHOOK_SECRET="your-random-secret"

# 4. One-time Claude + Cursor CLI login into the persistent auth PVC
kubectl apply -f k8s/pod-auth-setup.yaml
kubectl -n verifyx-factory wait --for=condition=Ready pod/factory-auth-setup --timeout=60s
kubectl -n verifyx-factory exec -it factory-auth-setup -- bash
# inside pod: `claude login` and `agent login`, then exit
kubectl delete -f k8s/pod-auth-setup.yaml

# 5. Open the live Flue Control UI locally
kubectl -n verifyx-factory port-forward svc/verifyx-factory-flue 3000:3000
# Browse to http://127.0.0.1:3000
```

*(Prefer zero-API-key periodic Jobs instead of the always-on Flue server? Apply `k8s/cronjob-factory.yaml` instead of `k8s/deployment-flue.yaml`.)*

---

## GitHub Webhooks (Optional Real-Time Triggers)

Expose `POST /webhooks/github` (e.g. via a Cloudflare Tunnel to `http://127.0.0.1:3000/webhooks/github`), set `GITHUB_WEBHOOK_SECRET`, and subscribe your repo webhook to:
- `Issues` and `Issue comments` (a `factory:queued` label starts work at once; your closes, labels and comments on
  waiting issues count immediately)
- `Pull requests`, `Pull request reviews` and `Pull request review comments` (wake that PR's durable PR Pilot run on
  pushes and on Devin Review / Cursor Bugbot / reviewer feedback)
- `Check suites` (wakes the PR's PR Pilot run as soon as `Verify / Checks` finishes)
- `Workflow runs` (a finished deploy workflow wakes the after-merge runs waiting for it)

---

## Skills, MCP & Post-Deploy Validation

### Bundled Agent Skills (Flue + Claude Code + Cursor CLI)
- `skills/cloudflare-platform/SKILL.md` — `cf` CLI, `wrangler`, VerifyX Worker fleet, two-vault rules, read-only guardrails
- `skills/typescript-codex/SKILL.md` — VerifyX strict TypeScript Codex rules (Zod 3, zero `any`/`!`, boundary validation, typed D1 rows, `vp lint`/`fmt`, `audit:codex`)
- `skills/verify-deployed-task/SKILL.md` — post-deploy verification runbook for live Cloudflare Workers
- **Official `cloudflare/skills`** — cloned into the worker image at build time and automatically symlinked into `/agent-home/.claude/skills` and `/agent-home/.cursor/skills` by `docker/worker-entrypoint.sh`

### MCP Servers (Flue `useMcpConnection` + Worker CLIs)
- **Cloudflare Docs MCP** (`https://docs.mcp.cloudflare.com/mcp`) — enabled automatically (zero auth) in both Flue and Claude/Cursor worker containers.
- **Cloudflare Code-Mode API MCP** (`https://mcp.cloudflare.com/mcp`) — enabled automatically when `CLOUDFLARE_READONLY_API_TOKEN` is set in `.env` / K8s Secret.

### Validate a Deployed Task (Read-Only)
Set a **read-only** Cloudflare token (`CLOUDFLARE_READONLY_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`) with only Read scopes (`Workers Scripts:Read`, `Workers Tail:Read`, `Workers Observability:Read`, `D1:Read`, `Zone:Read`, `WAF:Read` — never Edit/Deploy/Secrets). Then validate from:
- **Flue Control UI / Chat:** ask `FactoryDirector` *"Validate deployed platform-idp"* (calls `validate_deployment` + read-only Cloudflare MCP).
- **HTTP API:** `GET http://127.0.0.1:3000/api/validate?service=platform-idp` (or `?tenant=<slug>`).
- **CLI:**
  ```powershell
  docker compose --env-file .env -f docker/docker-compose.yml run --rm flue-factory `
    node /app/src/cli.mjs validate --service platform-idp
  ```

---

## Speed & Resilience

- **Event-driven PR handling:** GitHub webhooks (PR merged/updated, check runs, workflow runs, deployment
  status, reviews) trigger the PR shepherd directly, with no LLM round-trip. Bursts are coalesced, each delivery is
  handled once, and open PRs are re-checked every `FACTORY_INFLIGHT_POLL_SEC` seconds as a safety net.
- **Pipelining:** new independent issues start while earlier PRs are in CI, review, or deploy.
- **Overlapped verification:** after Gate A (and the deterministic secret scan) the branch is pushed as a draft PR,
  so CI runs while Gate B reviews; the Devin review runs while CI is pending, and GitHub auto-merge lands eligible
  PRs the moment required checks pass (only when branch protection enforces them).
- **Faster fix loops:** the failed Gate A check is re-run first, Claude fixers resume the implementer's session,
  lint is auto-fixed, and high-tier issues race two providers.
- **Deploys stay in GitHub Actions:** `templates/verifyx/.github/workflows/deploy-gradual.yml` does canary → soak →
  promote or roll back. Set `"rollbackWorkflow": "deploy-gradual.yml"` on a repo in `config/repos.json` and the
  factory dispatches a rollback when its post-deploy canary breaches.
- **Resilience:** idempotent GitHub reads retry with backoff (rate limits wait ≥ 1 minute), state writes are
  fsynced and a corrupt state file is preserved, and SIGTERM drains cleanly (`/readyz` turns 503) and reaps
  worker containers. Interrupted work resumes on boot from checkpoints.
- **Lead time:** `GET /api/metrics/lead-time` (and the Evals view) shows p50/p90 per stage, start to deploy.

## Dependencies and prerequisites

- **Declared dependencies** (`## Dependencies`, `Depends on #N`, `Blocked by #N` in an issue body, or GitHub's
  blocked-by links) hold an issue back until those issues are closed.
- **Prerequisites first:** an issue that others are waiting on is scheduled ahead of other work, at the priority
  of the most urgent issue waiting on it.
- **Discovered mid-build:** when the implementer finds that other work must land first, it reports it
  (`blocked_by`, or `prerequisites` for work with no issue yet). The factory opens issues for the missing work,
  adds `Depends on #N` to the issue, keeps it queued and resumes it automatically once the prerequisites close,
  instead of blocking it for a human.
- **Self-heal:** issues already blocked only because an open issue has not landed are converted to waiting the same
  way, once each.

## Operations (running unattended)

- **Needs you** (Mission Control): one list of decisions, blocked work, rule approvals, login warnings and factory
  health, with a daily digest to your alert channel (`FACTORY_DIGEST_SCHEDULE`, Slack/Discord/webhook settings).
  The list includes issues labelled on GitHub (not only tracked runs) and issues ready to queue, oldest first, with how
  long each has waited; select several to approve, queue, defer or close them at once. **Show card in Build** jumps to
  the issue's card.
  Each item opens into a decision card (**Decide**): labels, block reason, rejected fix attempts, open review
  findings, the description and latest comments; **Summarize & suggest** (a quick read-only model run, cached 30
  minutes) gives a summary, a recommendation and suggested instructions you can use as your decision; then
  **Approve & queue** (with your comment), **Approve & run now**, **Defer**, **Park**, **Close issue**, **Discuss in
  Research & Plan** or **Card in Build**.
  **Discuss** on a decision or blocked item opens a Research & Plan conversation linked to the issue, seeded with
  its status, the reasons fix attempts were rejected, open review findings and recent comments. A decision bar on
  that conversation then acts on what you concluded: **Retry with instructions** (used as the fixer's
  instructions), **Return to queue** (closes the PR, keeps the branch and saved progress), **Close issue**, or
  **Redesign** (the agent drafts a new plan; publishing it closes the original issue and its PR).
- **Watchdog**: a start-up self-test (GitHub, the queue, git, CLIs; `GET /api/health`, `POST /api/self-test`), an
  alert when work is queued but passes claim nothing, when the same error repeats, and when a pipeline in an active
  step goes quiet for 30 minutes.
- **Blocked** (Mission Control): every blocked issue on one screen, oldest first, filterable by cause (agent stopped,
  CI, review findings, Gate A, Gate B, infrastructure, merge conflicts). Each card shows the full reason and why the
  last fix attempts were not pushed, with all actions on the card: Retry (with or without instructions), Return to
  queue, Merge anyway (when there is a PR), Discuss, Defer and Close, plus bulk actions.
- **Parking** (`parking` per repo; VerifyX: `sdk`, `horizon:next`, `horizon:later`): parked issues are left out of
  "Needs you" (shown in a collapsed "Parked for later" section grouped as SDK, Integrations, Next, Later), the queue,
  decision reading and triage. **Park** adds `horizon:later`; **Bring back** adds `unparked`. A release rule frees
  SDK work automatically once no open, unparked `phase-0`..`phase-3` issue remains, and tells you.
- **Your decisions are read**: on issues labelled `needs-owner-approval`, the coordinator reads your latest comment.
  Approved goes back in the queue, "not approved" or "deferred" gets the `deferred` label (out of the queue), an
  explicit close is closed, and questions stay. Each comment is handled once.
- **Nothing stays stuck by accident**: issues marked in progress with no running pipeline and no activity for 2 hours
  go back in the queue; infrastructure failures (a missing CLI, an expired login, Docker trouble, every CLI
  rate-limited) requeue the issue up to 3 times instead of blocking it; issues blocked by causes that are now fixed
  (the old time limit, a missing CLI) are retried once.
- **Gate A**: forbidden CI/config edits are reverted to `main` instead of costing fix attempts
  (`FACTORY_REVERT_FORBIDDEN=false` to turn off), and a first build over `FACTORY_PR_MAX_LINES` (1200, not counting
  tests, docs, generated and lock files) fails with "split the rest into split_off" (label `large-change-ok` to
  allow a larger one). The coordinator also splits clearly too-large issues into parts before they are claimed.
- **Throughput and cost**: the open-PR limit defaults to 3 (`FACTORY_MAX_OPEN_PRS`); small, docs-only and test-only
  changes use the fast verifier (security-sensitive ones never do); the coordinator skips a run when the queue and
  `main` have not changed (under 6 hours).
- **Backlog triage**: each coordinator run checks a few unqueued issues (`FACTORY_TRIAGE_BATCH`, 3) and lists the
  ready ones in "Needs you" to queue in bulk; nothing changes on GitHub until you queue them.
- **Weekly report** (`FACTORY_WEEKLY_REPORT_SCHEDULE`, Mondays 08:00; `GET /api/report/weekly`): PRs merged,
  first-try success, median claim-to-merge time, and what blocks work now.
- **Agent supervision, not a timer**: agents keep working while they make progress (new output or tool calls, or
  changes in the worktree). A run is stopped only when it loops, prints nothing for 10 minutes, or makes no progress
  for 20 (`FACTORY_AGENT_NO_PROGRESS_MIN`); the next CLI continues from the partial work. A safety ceiling of 4 hours
  (2 for fixers and verifiers; `FACTORY_AGENT_MAX_MIN`, `FACTORY_AGENT_MAX_MIN_SHORT`, `0` = none) guards against
  runaway use.
- **Progress is never lost**: while agents work, their changes are saved every 5 minutes
  (`FACTORY_CHECKPOINT_MIN`) to a `factory-checkpoint/issue-<N>` branch, and again whenever a run ends without a PR
  (blocked, failed, waiting, stopped). The saving uses a temporary index, so the agent's files are untouched. The
  next attempt restores the work onto the latest `main` (only the attempt's own changes, so newer commits are kept)
  and is told to continue from it. The branch is deleted once the PR is open. Self-update waits while pipelines are
  mid-run (up to 2 hours).
- **Self-update**: `scripts/self-update.ps1` (Windows Task Scheduler) or `scripts/self-update.sh` (cron), every 15
  minutes: updates only when the factory repo's `main` is ahead and its CI passed, rebuilds, waits for `/api/health`,
  and rolls back if unhealthy. Skips when the checkout has local edits.
  When GitHub refuses to start the factory's CI (billing or spending limit), self-update verifies the commit on this
  machine instead: typecheck, tests and build in a `node:26-bookworm` container on a clean copy of the commit (no Node
  on Windows, no GitHub minutes). A commit that passes is installed; one that fails is skipped until a newer one
  arrives. `FACTORY_SELF_UPDATE_LOCAL_CHECKS=off` turns this off.
- **Safeguards**: at most `FACTORY_MAX_ISSUES_PER_HOUR` (12) new issues per repo per hour and no duplicate titles
  within a day; a broken `main` gets one P0 issue that is fixed first; a CI failure that does not reproduce locally
  re-runs CI once (suspected flaky; listed in `flaky-tests.json`) before any fix.
- **Logins**: GitHub and Cloudflare tokens are checked daily (`FACTORY_CREDENTIALS_SCHEDULE`) and flagged 7 days
  before they expire.
- **Backups**: daily snapshot of the state volume (`FACTORY_BACKUP_SCHEDULE`, keeps `FACTORY_BACKUP_KEEP` = 14 days).
- **Models from evals**: with at least 8 runs (`FACTORY_EVAL_ROUTING_MIN_RUNS`), a driver scoring 25+ points below
  the best is no longer picked first (it stays in the failover chain); `FACTORY_EVAL_ROUTING=false` turns it off.
- **Research tasks**: the coordinator writes a research proposal for design issues; approving it adds
  `research-approved`, and the factory then writes the design document.
- **Security auto-merge** (`mergePolicy.securityAutoMerge`, off by default): PRs blocked only by `security` may merge
  when small (8 files / 300 lines), Gate B-Sec passed, CI is green and no threads are open.
- **Nightly smoke** (`.github/workflows/nightly-smoke.yml`, `npm run smoke`): the end-to-end flows run every night.

## Coordinator and autonomous PR decisions

- **Coordinator** (every 30 minutes, `FACTORY_COORDINATOR_SCHEDULE`, or "Check queue now" on the Build view): a
  read-only model on your CLIs checks up to 5 queued issues at a time against the latest `main` before anyone
  claims them. Hidden dependencies are declared in the issue (`Depends on #N`, so the scheduler builds the
  prerequisite first), missing prerequisites get their own issues, and product questions are raised as
  `needs-owner-approval` up front. Issues are re-checked when `main` changes or after a day.
- **Research-owned work:** issues whose deliverable is a design or architecture document (title "Design: …", or a
  `design`/`architecture`/`research` label) are left to the research agents and never claimed by the coding pipeline.
  Coding agents cannot edit the repo's research-owned paths (`researchOwnedPaths`; for VerifyX `architecture/**`,
  except the threat model and the security/status lists its AGENTS.md requires): Gate A rejects such edits and the
  fixer reverts them.
- **Generated files** (`generatedFiles` per repo, e.g. VerifyX's tenant migrations bundle) are never hand-merged:
  on a conflict the factory takes `main`'s version and re-runs the generator.
- **Stale conflicted PRs are rebuilt** on the latest `main` once a patch attempt has failed, or straight away when
  you retry one, even when they also fail CI or have review findings.
- **CI failures that also happen on `main`** are recognised (the failing test is re-run on the latest `main`): the
  factory says so on the issue and waits for `main` to change instead of spending fix attempts.

## After-deploy acceptance criteria

Some criteria can only be shown by a deployed system (for example "measured `/token` latency by region before and
after for a new APAC tenant"). Gate B marks them **after deploy** instead of failing the change: they are listed in
the PR under "After deploy", and once the change is deployed the factory opens one "Post-deploy check" issue for
the owner (labelled `needs-owner-approval`, so the factory does not try to implement it). Only criteria a live
system can show qualify; code, tests, docs and threat-model criteria still pass or fail, and real defects still go
back to the fixer. Plan checks warn when a planned criterion needs a live system.

**Measured automatically.** `postDeploy.delayMin` (default 30) minutes after the deploy, the factory measures the live
system and a model judges each after-deploy criterion against the numbers (PASS / FAIL / INCONCLUSIVE). Results are
posted on the post-deploy issue, which closes itself when everything passes. Configure per repo in
`config/repos.json` → `postDeploy`:
- `probes`: HTTPS requests to time (sequential, at most `maxRequests`), optionally with a client-credentials grant
  whose secrets come from the environment (for example the `/token` endpoint of a test tenant);
- `testTenants`: names of tenants the probes may use (for example `apac`);
- `cloudflare`: account id and Worker scripts for before/after Worker timings per Cloudflare location, using a
  read-only token in `FACTORY_CF_ANALYTICS_TOKEN`.
Probes are read-only and timed from the factory host; regional numbers come from Cloudflare's analytics. Anything not
configured is reported as missing, and that part stays on the issue for you. `FACTORY_POST_DEPLOY_CHECKS=false`
turns it off.

## Rule checks (Semgrep)

Gate A runs [Semgrep Community Edition](https://semgrep.dev) (LGPL-2.1, pinned in the worker image) on the
change's new and modified TypeScript, JavaScript and Go files. It needs no model and costs no tokens.

- **Rules:** the factory's baseline in `rules/semgrep/` (for example `eval`, disabled TLS checks, shell-command
  injection, timing-unsafe secret comparisons, unverified JWTs, and `InsecureSkipVerify` / shell exec in Go),
  rules kept in the factory for one repo in `rules/semgrep/repos/<repo name>/` (VerifyX: tenant-scoped user
  storage, no wildcard CORS, no `passThroughOnException`, no raw SQL on `users`), and the target repo's own
  rules in `.factory/semgrep/*.yml` (same format), all picked up automatically.
- **Enforcement:** `ERROR` and `WARNING` findings on lines the change added or modified fail Gate A and go back
  to the fixer as `path:line rule [SEVERITY] message`; existing findings elsewhere in a touched file are
  reported but do not block, and `INFO` rules are ignored. A wrong finding can be silenced on its line
  with `// nosemgrep: <rule-id>` and a reason.
- **Settings:** `FACTORY_SEMGREP=false` turns it off; `"semgrep": false` in `config/repos.json` turns it off for
  one repo. Where Semgrep is not installed (local mode on a Mac), the check is skipped with a note.

## Project rules (learned from reviews)

Like Cursor Bugbot's and Devin's repo rules, every implementer, fixer and Gate B verifier gets a set of
project rules, combined from three sources:

- **Curated, learned from history:** `rules/review/<repo>.md`. VerifyX's rules were distilled from 179 Devin
  Review and Cursor Bugbot findings on its PRs (partial saves that revert other edits, missing tenant/database
  scope, fail-open security paths, token checks after consumption, non-atomic counters and locks, incomplete
  deletions, unguarded forms, missing regression tests), each citing the PRs where it happened. Edit freely.
- **The repo's own:** `.factory/review-rules.md` in the target repo, if present.
- **Learned automatically:** findings from PR reviews, CI failures and Gate B that recur (seen at least twice)
  are added as rules on the next run.
- **Learned, distilled and approved (Mission Control → Rules):** every night (`FACTORY_RULE_LEARNING_SCHEDULE`,
  default 03:30), or on "Learn now", a model on your CLIs reads the new findings (PR reviews, CI failures with the
  failing assertion, Gate A/B defects, reverts, follow-up fixes, blocked PRs, your Mission Control instructions)
  and proposes a few general rules, each with why, bad/good examples, paths and severity. Where the mistake is a
  code pattern it also drafts a Semgrep rule, kept only if it flags the bad example, passes the good one and
  stays quiet on today's code. You approve, edit or reject; approved rules reach every agent immediately, and
  "Open PR" commits them to the repo (`.factory/review-rules.md`, `.factory/semgrep/learned.yml`). The Rules
  view also shows how often each rule fired (Semgrep hits, Gate B citations, `nosemgrep` silencing) and flags
  noisy ones to retire.

Gate B treats a change that breaks a rule as a defect, so it goes back to the fixer before the PR opens.
Rules that can be checked mechanically belong in Semgrep (`rules/semgrep/`), above.

## No API keys: Flue on the CLIs' OAuth logins

The Flue director agent's model is `factory-cli/auto` (`src/flue/cli-provider.ts`), a Flue/Pi provider registered
with `setProvider()` that sends each model call through your agent CLIs (Claude Code, Cursor, Antigravity, Devin)
using their existing OAuth logins. It reuses the factory's driver failover, rate-limit cooldowns, health tracking
and execution mode (local, Docker or sbx). To prefer one CLI, set `FLUE_DIRECTOR_MODEL=factory-cli/claude` (or `cursor`,
`antigravity`, `devin`); it is tried first and the others remain as failover. Flue still provides the durable conversations (`db.ts`), tools with `step.do()`, MCP
connections and skills; `observe()` logs any agent work that fails or is aborted.

## Evals

- **One record per attempt** in `state.db`, followed through PR, merge, deploy, revert (90 days) and follow-up
  fixes (14 days). Shown with 95% confidence intervals; models with fewer than 5 finished attempts are not ranked.
- **Per role:** implementer, fixers and verifier are credited separately; the verifier's misses (review findings,
  CI failures or reverts after a Gate B pass) are tracked. Claude runs record turns, cached tokens and cost.
- **Transcripts** of every agent run (secrets redacted) are kept 7 days (30 if the run failed); open them from Evals.
- **Routing:** the implementer that actually ships for a tier goes first (`FACTORY_EVAL_ROUTING=false` disables).
- **Regression suite from your own merged PRs:** `node src/cli.mjs evals:mine`, `evals:validate`,
  `evals:run --driver claude [--trials 3] [--no-lessons]`, `evals:report` (pass@1 and pass^k per CLI).

## Task brief (research before each issue)

Before an issue is implemented for the first time, a read-only research run on the latest `main` writes a **task
brief** (`prompts/task-brief.md`, `src/task-brief.mjs`): testable acceptance criteria (the definition of done), the
tests to write first, the files and symbols to change, one existing file to follow, the check commands, constraints,
and what to split off. Paths are checked against the checkout with plain code (a file that does not exist is marked
as new; an example that does not exist is dropped). The brief is stored with the issue, posted on it as a comment, and
added to the issue text in every later stage, so the implementer, the fixers and the Gate B reviewer work from the same
criteria. It replaces Auto-Clarify when it succeeds, unless it finds a question only you can answer. One extra
high-tier run per issue (two tries at most); `FACTORY_TASK_BRIEF=false` turns it off. Attempts record
`taskBrief: true`, so ship rates with and without a brief can be compared.

## Unblock research (a blocked issue gets a diagnosis, not just a label)

A blocked issue is researched before it waits for you (`src/unblock-research.mjs`, `prompts/unblock-research.md`).
On each factory pass, beside the pass and one issue at a time, a read-only research agent gets the factory's evidence
(the block reason, earlier failures, rejected fixes, the last rework plan, the task brief, the tails of the last agent
runs) and the latest `main`, finds the root cause and chooses one next step. Plain code then carries it out:

| The research agent finds | The factory does |
|---|---|
| The work can succeed with better instructions | Retries with the plan (as the retry instructions; PR fixers get it too) |
| CI failed or was cancelled for reasons outside the change | Returns the PR to PR Pilot and re-runs CI |
| Other open issues must land first | Waits for them and resumes automatically |
| Only you can decide | Posts one question with a recommendation and options; adds `needs-owner-approval` |
| The factory's own setup is at fault | Records it as a papercut; the issue stays blocked |

Code has the last word: a low-confidence diagnosis, a retry with no plan, a CI re-run with no PR, and any block about
gate integrity, secrets or security findings become a question for you instead. Each block is researched once, and an
issue is moved on automatically at most `FACTORY_UNBLOCK_RESEARCH_MAX` (2) times, so research cannot become a retry
loop. Every diagnosis is posted on the issue and its lesson is kept. `FACTORY_UNBLOCK_RESEARCH=false` turns it off.

## Research runs: strongest model, cached project knowledge, a daily budget

- **Model:** task briefs and unblock research run on the most capable model: Claude Fable 5.2 by default
  (`FACTORY_RESEARCH_MODEL`, else `FACTORY_PLANNER_MODEL`), failing over only to the CLIs in
  `FACTORY_RESEARCH_FAILOVER` (default `cursor` on its strongest model). There is no fallback to a weaker default
  model: with no listed CLI available there is no research run, and the factory carries on without it.
- **Project knowledge, cached:** `src/project-knowledge.mjs` builds a project map with plain code (no model, no
  tokens; about 20 ms on VerifyX): the repository's rules, every package with its purpose and check commands, scripts,
  design documents, migrations, and any facts the repository keeps in `.factory/project-knowledge.md`. It is rebuilt
  only when the default branch moves and kept in `<state>/project-knowledge/`. It is the first section of every
  research prompt and is the same text until the repository's structure changes, so prompt caches can reuse it and
  research starts from the map instead of exploring the layout again. `FACTORY_PROJECT_KNOWLEDGE=false` turns it off.
- **Budget:** research runs are counted per day (`<state>/research-budget.json`); past
  `FACTORY_RESEARCH_MAX_PER_DAY` (40; 0 = no limit) briefs and unblock research are skipped until the next day.

## Research quality and fix guidance (plain code, no tokens)

- **Check failures carry their fix** (`src/remediation.mjs`): the Gate A fixer is told how that kind of failure is
  fixed here, the repository's own hint first (`"fixHint"` on a `gateACommands` entry, or
  `"remediation": { "<check name or pattern>": "..." }` in the repo's config), then a built-in hint per kind of check
  (format, lint, typecheck, tests, Semgrep, migrations, threat model, wiring, change size, audits).
- **Research claims are verified:** a symbol the task brief names in an existing file is looked up in that file and
  flagged when it is not there; an unblock diagnosis that cites several files, none of which exists, is not acted on.
- **Briefs are graded:** at Gate A the brief's named files are compared with the files the change touched (precision
  and recall, recorded on the attempt). `/api/evals` shows `insights.taskBrief`: ship rate with and without a brief,
  and the average precision and recall of graded briefs.
- **Doc gardening:** whenever the project map is rebuilt, the agent guides (`AGENTS.md` at the root and per package)
  are checked for paths that no longer exist (patterns, build output and git-ignored files excluded). A stale
  reference is recorded as a papercut and reaches Needs you once seen on two versions of the branch.

## Agents that survive a redeploy, an app check, curated knowledge, parallel research

- **Agents survive a redeploy** (`FACTORY_SURVIVABLE_AGENTS=true`, docker mode, off by default): an implementer or
  fixer container is started detached and named after its worktree and role; its prompt comes from a file on the
  shared volume and its output is read with `docker logs -f`. When the factory restarts, the container keeps working.
  The resumed pipeline step asks for the same worktree and role and is attached to the running container, or handed
  its result if it finished meanwhile, instead of starting over. One writer per worktree: before anything else writes
  there, an agent still running in it is waited for. Containers nobody came back for are removed after
  `FACTORY_SURVIVABLE_MAX_HOURS` (6). Read-only runs (verifier, research) stay ordinary containers.
- **App check** (opt-in per repo): `"appCheck": { "command": "...", "timeoutMin": 10, "paths": ["packages/server/"] }`
  in `config/repos.json`. Before Gate B the command runs on the worktree with the change; it should start the app,
  exercise it, print what it saw and exit non-zero when it does not behave. Gate B gets the result as evidence, and a
  failing check is a blocker unless the reviewer shows it is unrelated. Its output must be git-ignored.
  `FACTORY_APP_CHECK=false` turns it off.
- **Curated project knowledge:** when a repository has no `.factory/project-knowledge.md`, the research agent writes
  the cross-cutting facts once (at most 25, each citing a file; facts whose file does not exist are dropped). They are
  kept in `<state>/project-knowledge/<repo>.curated.json`, become part of the cached project map, and are refreshed
  after `FACTORY_KNOWLEDGE_REFRESH_DAYS` (14). One research run per refresh, counted in the daily budget.
- **Parallel research sub-agents** (`FACTORY_RESEARCH_FANOUT=true`, off by default): for a large issue that names two
  or more packages, one read-only sub-agent per package (at most `FACTORY_RESEARCH_FANOUT_MAX`, 3) researches it in
  parallel with a fixed output and a boundary, and the lead agent writes the task brief from their findings. Each
  sub-agent is one research run and counts against the daily budget.

## Past work, dependents, and proof that research pays

- **Past work and dependents instead of a knowledge graph** (`src/past-work.mjs`, plain code): the task brief research run gets recent commits on the packages and files the issue names, earlier factory issues on that code that were blocked or reworked (with why), and, from the workspace manifests, which packages depend on each named package and how many test files it has. `FACTORY_PAST_WORK=false` turns it off.
- **Control group:** a fixed share of issues (`FACTORY_TASK_BRIEF_HOLDOUT_PCT`, 20; chosen by issue number) gets no task brief. `/api/evals` -> `insights.taskBrief.controlGroup` is the fair comparison for the ship rate with a brief. Set it to 0 once the answer is clear.
- **Was the definition of done enough?** At the first Gate B review of a briefed issue the factory records how many criteria passed and whether a serious defect was found although every criterion passed (`insights.taskBrief.avgCriteriaPassed`, `criteriaMissed`).
- **Holdout scenarios** (`src/holdout.mjs`): shell scripts you keep in `<state>/holdout/<repo name>/*.sh` (never mounted into agent containers, never put in a prompt) run on the change before Gate B. The reviewer is told which scenario failed and what it printed, not the script. `FACTORY_HOLDOUT=false` turns it off.
- **Ablation with a noise band:** `npm run eval:ablate` replays the full configuration twice; the difference is the noise, and a variant (without lessons, project rules, task brief, project map, past work) counts as better or worse only beyond it.

## Fewer hand-offs to you, and finishing what is started

- **A failure that is not the change's fault does not block it** (`src/gate-a-reach.mjs`): when every error of a failed Gate A check is in a package the change does not edit and that does not depend on anything it edits (worked out from the workspace manifests), no fixer runs. One top-priority "Main is broken" issue is opened (or found by its marker), and the issue waits for it and resumes by itself. Changes to root configuration are never excused. `FACTORY_GATE_A_REACH=false` turns it off.
- **Prerequisites are queued:** an approved issue never waits on work nobody will start. Open prerequisites that are not queued, blocked, waiting on you, deferred or parked are put in the queue, when the wait starts and on every pass. Missing work the implementer reports is opened as issues under the same epic. Dependency cycles are reported as papercuts. `FACTORY_AUTO_QUEUE_PREREQUISITES=false` turns the queueing off.
- **Questions for you go to the research agent first:** an issue that stops with `needs_owner_approval` is researched like a blocked one. When the repository answers the question, the decision becomes the retry instructions and the issue continues; otherwise you get the question with a recommendation. Cryptography, new dependencies, secrets and production infrastructure always stay with you.
- **Finish what is started:** a free slot goes to started work first, by stage, then the issue with work already done, then the longest wait (it was newest first), including started issues of other epics.

## Research & Plan

- The planner is read-only on GitHub (optional `FACTORY_PLANNER_GH_TOKEN`), issue text is treated as untrusted,
  and follow-up turns resume the same Claude session. Quick-answer and deep-research modes; live activity is shown.
- Drafts are checked automatically (files exist, dependencies and order, acceptance criteria, migrations,
  parallel collisions, readiness) and repaired by the planner, then reviewed by a different CLI.
- You can edit, reorder, delete or regenerate subtasks before approving. Publishing is resumable (no duplicates).
- Plans can reuse open issues: a subtask (or the epic) with `existing_issue` updates that issue in place (a plan
  section in its body, extra labels, linked to the epic; its title and description are kept) instead of opening a duplicate.
- The chat works like Claude Desktop: a conversation list, answers that stream in smoothly, Retry/Edit, and Esc to stop.
- One planning thread per repo, plan history, interrupted turns resumed after a restart, and plan quality
  (how each plan's subtasks fared) fed back into the planner.

## Docker Sandboxes (sbx) mode

Agents can run in [Docker Sandboxes](https://docs.docker.com/ai/sandboxes/) microVMs instead of plain containers:
each worktree gets its own sandbox (own kernel and Docker daemon) with sbx's network policy, and credentials
can stay on the host. The factory runs every CLI itself inside a generic `shell` sandbox, so Claude, Cursor,
**Antigravity** and **Devin** all work, and read-only runs (the verifier) are enforced by reverting any change.

Windows 11 (Intel/AMD) setup, in an elevated PowerShell:

```powershell
Enable-WindowsOptionalFeature -Online -FeatureName HypervisorPlatform -All   # then reboot
winget install -h Docker.sbx
sbx login
sbx policy init balanced
```

1. **Template with your CLIs and logins:** create a sandbox from the worker image, sign in to each CLI once
   (`claude` /login, `cursor-agent login`, Antigravity, `devin`), then save it as a template
   (see [Saving a sandbox as a template](https://docs.docker.com/ai/sandboxes/usage/)). Set
   `FACTORY_SBX_TEMPLATE` to it.
2. **Host bridge** (sbx needs the host hypervisor, so the containerized factory calls it):
   ```powershell
   $env:FACTORY_SBX_BRIDGE_TOKEN = "<same value as in .env>"; $env:FACTORY_SBX_HOST_ROOTS = "C:\factory-data"
   node scripts/sbx-bridge.mjs
   ```
3. **Start the factory** with the override (repos/worktrees move to `FACTORY_SBX_HOST_DATA`):
   ```powershell
   docker compose --env-file .env -f docker/docker-compose.yml -f docker/docker-compose.sbx.yml up -d flue-factory
   ```

Running the factory directly on the host instead (`FACTORY_EXECUTION_MODE=sbx`, no bridge) also works.

## State

Factory state lives in SQLite (`state.db` next to `FACTORY_STATE_FILE`, WAL mode, built into Node 26, no extra
dependency). An existing `state.json` is imported once and kept as `state.json.migrated`. Writes are per issue and
transactional, so the server and the CLI can run at the same time; webhook delivery IDs are stored there too.

## Development & Verification

```bash
npm run typecheck   # TypeScript 7 (tsc --noEmit) for the server and web/ (Control UI)
npm test            # node --test test/*.test.mjs
npm run build       # vite build (produces dist/server.mjs + dist/web)
npm run dev         # local Vite + Flue dev server (http://localhost:5173)
```

### Control API access
- Cross-site browser writes to `/api/*` and `/agents/*` are always rejected (CSRF guard), so other
  sites open in your browser cannot drive the factory.
- Set `FACTORY_API_TOKEN` whenever the server is reachable beyond loopback. The Control UI asks for
  the token on the first `401` and keeps it in the browser's local storage; CLI clients send
  `Authorization: Bearer <token>`.
