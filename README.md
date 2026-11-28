# verifyx-factory

Autonomous, containerized software factory for the VerifyX repositories (`VerifyX`, `verifyx-agentd`, `verifyx-playground`, `verifyx-www`), powered by **Flue 2.3** (by the Astro team) running locally on Node + SQLite WAL + Docker/Kubernetes — while keeping **heavy coding & verification on your flat-rate Claude Code + Cursor CLI subscriptions**.

---

## Hybrid Architecture (Flue Harness Benefits + Flat-Rate Subscriptions)

```text
Browser (http://127.0.0.1:3000)   GitHub Webhooks (HMAC-SHA256)   Built-in Cron (*/10)
              │                               │                           │
              └───────────────────────────────┴───────────────────────────┘
                                              ▼
                 Flue 2.3 Local Server (src/app.ts + SQLite WAL src/db.ts)
                  • Durable append-only conversations & step.do() recovery
                  • FactoryDirector agent (lightweight Haiku / cheap model)
                  • Live local Web Control UI + /agents/factory/:id SSE API
                                              │
                 Durable Flue Tools (src/tools/factory-tools.ts)
                  ├── plan_epic        (0 tokens: gh GraphQL sub-issues + deps)
                  ├── shepherd_prs     (VMware CI + Devin Review / Cursor threads)
                  └── run_factory_pass (ephemeral Docker containers):
                        ├── [Container 1: rw]  Claude Code CLI (failover → Cursor CLI)
                        │                      + Gate A (VerifyX verify.yml checks, 0 tokens)
                        └── [Container 2: :ro] Independent Verifier (Cursor CLI / fresh Claude)
                                               kernel-enforced read-only diff audit → PASS/FAIL
```

### Why This Hybrid Wins
- **All Flue 2.3 harness benefits locally:** SQLite WAL durable conversations, `step.do(...)` crash recovery, verified GitHub webhook ingress, `croner` scheduling, and a live local Web Control UI.
- **No API keys, near-\$0 marginal token spend:** Every model call, including the thin `FactoryDirector` coordinator (`factory-cli/auto`), runs through your flat-rate CLI subscriptions (**Claude Code**, **Cursor**, **Antigravity**, **Devin**) with their OAuth logins, inside Docker or Docker Sandboxes, with automatic rate-limit failover.
- **\$0 compute & CI:** Local Docker / Kubernetes + your existing **VMware Workstation Pro self-hosted runner** (`Verify / Checks`) + **Devin Review / Cursor** PR reviews.
- **Dual execution modes:** Run the full **Flue 2.3 Server + Web UI** (`npm run build && npm start` / Docker Compose / K8s Deployment), OR run the **zero-API-key CLI** (`node src/cli.mjs run --repo VerifyX --epic 541`) anytime.

---

## Merge Policy (Fail Closed)

Controlled by `FACTORY_MERGE_POLICY` (`.env` or `k8s/configmap.yaml`):

- **`auto-low-risk` (default):** Auto-merges (squash) **only** when ALL are true:
  1. `Verify / Checks` CI is green, Independent Verifier passed, and 0 unresolved review threads remain.
  2. Issue carries a low-risk label (`documentation`, `test`, `chore`) or `priority:P3`, and NO high-risk label (`security`, `priority:P0`, `priority:P1`, `vault`, `signer`, `control-plane`, `rbac`, `pricing-billing`).
  3. **Path override:** Diff touches **zero** sensitive paths (`migrations/`, `packages/vault/`, `packages/signer/`, `packages/control-plane/`, `packages/server/`, `wrangler*`, `pnpm-lock.yaml`, `.github/`, `infra/`).
  4. Diff is ≤ 12 files and ≤ 400 changed lines.
  - Everything else parks at `factory:ready-for-review` for your 1-click merge while the factory moves straight to the next independent subtask.
- **`human-only`:** Every verified PR parks at `factory:ready-for-review` (never auto-merges).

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
- `Issues` (triggers immediately when you add `factory:queued`)
- `Pull request reviews` & `Pull request review comments` (wakes PR Shepherd on Devin Review / Cursor feedback)
- `Check suites` (wakes PR Shepherd as soon as your VMware runner finishes `Verify / Checks`)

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

## Running unattended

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
- **Durable workflows: database password (`WORKFLOW_DB_PASSWORD`)** — a password you choose (not an existing account).
  Docker uses it as the `world` user's password in the `workflow-postgres` container and builds the factory's
  connection string from it (`postgres://world:<password>@workflow-postgres:5432/world`). It defaults to `world`.
  1. Generate one (PowerShell): `[guid]::NewGuid().ToString("N")`
  2. Add it to the factory's `.env`: `WORKFLOW_DB_PASSWORD=<value>`
  3. Start compose with that file, so the value is used (the compose file lives in `docker/`):
     `docker compose --env-file .env -f docker/docker-compose.yml up -d` (the self-update script already does this).

  Postgres sets the password only when it first creates its volume. If `workflow-postgres` already ran with another
  password, the factory cannot connect; recreate the volume once (it only holds durable-run records, not the factory's
  own data):
  ```
  docker compose --env-file .env -f docker/docker-compose.yml rm -sf workflow-postgres
  docker volume rm docker_verifyx-factory-workflow-db
  docker compose --env-file .env -f docker/docker-compose.yml up -d
  ```
- **Durable workflows (Vercel Workflow SDK, no Nitro)**: workflows live in `workflows/*.ts` (`"use workflow"`,
  `"use step"`). `npm run build` runs the SDK's standalone `workflow build` (it generates
  `.well-known/workflow/v1/flow.mjs` and `webhook.mjs`), then Vite with `@workflow/rollup`'s transform; the Hono app
  mounts those handlers (`src/durable.ts`). The routes have no authentication of their own, so requests that came
  through the tunnel or a proxy are refused. **On by default**: `docker compose up -d` also starts the Postgres World
  (`workflow-postgres`, set `WORKFLOW_DB_PASSWORD`); tables are created at boot and the worker starts with the server.
  If the engine cannot start, pipelines run directly and the log says `durable_unavailable_running_directly`;
  `FACTORY_DURABLE_WORKFLOWS=false` turns durable workflows off. Inspect runs with
  `npm run workflow:web`. First workflow: **owner decisions** — every issue waiting for you gets one durable run (a
  second start is refused), reminders are recorded after 1, 3 and 7 days (7 days also alerts), and the run ends when
  you act in Mission Control; it survives restarts and deploys. Second workflow: **after merge** — each merged issue
  gets one durable run that checks the deploy every 2 minutes (PR Pilot's existing logic for that issue only:
  reruns, remediation issue, canary probes, rollback, verification comment), then sleeps until the after-deploy
  checks are due and runs them; PR Pilot and the after-deploy cron skip issues a durable run owns. It ends on
  deployed, failed, skipped (no deploy ran) or unverified, and alerts after about 12 hours without a result.
  Third: the **issue pipeline** (phase 2): every claimed issue runs as one durable run (one per issue) in two steps:
  *implement* (claim, worktree, implementer; ends once the implementation is recorded, worktree kept and
  checkpointed) and *verify and publish* (resumes at Gate A from the kept worktree, then fixes, Gate B, PR). A crash
  re-runs only the current step, once; a finished implementation is never repeated. Fourth: **PR Pilot** — each open
  factory PR gets a durable run that does a PR Pilot pass for that PR every 5 minutes (CI fixes, review threads,
  rebuilds, auto-merge) until it is merged (the after-merge run takes over) or closed; the regular pass skips PRs a
  durable run owns. CLI agent runs cannot be re-attached after a crash (they are processes, not stored
  conversations), so their equivalent of Flue's dispatch/read split is the checkpoint the next attempt resumes from.
- **Fewer repeated blocks and faster decisions**:
  - *Wiring check* (before Gate B, 0 tokens): a new export in production source that nothing outside tests uses is
    sent back to the fixer (`FACTORY_WIRING_CHECK=false` turns it off).
  - *Polluted branch reset*: a retry whose branch differs from main by more than `FACTORY_POLLUTED_DIFF_FILES` (150)
    files is rebuilt from main; the old tip is kept as `refs/factory-backup/issue-N`.
  - *Draft reuse*: a retry reopens the draft PR that was closed when the issue blocked.
  - *Suggested decisions*: suggestions for waiting issues are computed every 30 minutes, grouped by recommendation in
    Needs you with one-click apply per group (each precomputed suggestion lasts 24 hours, `FACTORY_SUGGESTION_TTL_HOURS`,
    since each is an agent run); a daily digest at 09:00 (`FACTORY_DECISION_DIGEST_CRON`). Opt-in
    auto-approve for labels you choose: `FACTORY_AUTO_APPROVE_LABELS=tests,docs`.
  - *Durable runs* panel in Build (list, cancel), an alert when durable workflows stay unavailable for 15 minutes,
    and the workflow database (`pg_dump`) in the daily backup.
- **Routing by results**: before an issue starts, the CLI with the best record on the issue's packages (merged rate
  and first-pass rate, at least 4 attempts each for two CLIs, 15 points better) becomes its implementer; the scheduled
  one moves into failover (`kind_routing` in the logs; `FACTORY_KIND_ROUTING=false` turns it off).
- **Nightly end-to-end check**: with `E2E_SANDBOX_REPO` set (and the sandbox in `config/repos.json`), the factory opens
  a trivial issue there every night at 02:30 (`FACTORY_E2E_CRON`) and checks it is built, merged and closed by the
  real CLIs; a failure alerts. `POST /api/e2e/run` runs it now, `GET /api/e2e/last` shows the last result.
- **Time to deploy**:
  - *No-deploy merges free their slot in 15 minutes*: when no deploy workflow starts for a merge (path-filtered
    deploys), it is marked `deploy_skipped` after `FACTORY_NO_DEPLOY_RELEASE_MIN` (15) instead of holding a
    work-in-progress slot for the full deploy wait (`FACTORY_DEPLOY_WAIT_TIMEOUT_MIN`, 180, still used for a deploy
    that started and never finished).
  - *Webhooks wake durable runs*: CI finishing, a review or a push wakes that PR's durable PR Pilot run at once, and a
    finished deploy workflow wakes the after-merge runs waiting for it (they otherwise check every 5 and 2 minutes).
    Needs the GitHub webhook with "Check suites", "Workflow runs", "Pull requests" and "Pull request reviews" events.
  - *Stuck-stage alerts*: an issue that stays in a factory-driven stage past its limit (implementing 120, gate_a 60,
    gate_b 45, creating_pr 20, pr_open 180, merged 60, monitoring_deploy 60 minutes; `FACTORY_STAGE_LIMITS` as JSON
    overrides) gets one alert and a "stuck" entry on its timeline. Stages waiting on a person are not timed.
- **Architecture**:
  - *Factory identity*: with a GitHub App configured (`FACTORY_GITHUB_APP_*`), installation tokens are minted and
    refreshed every 45 minutes and every gh/git call acts as the app (`<app>[bot]`), so branch rules can keep it off
    `main` and away from merging its own work. Every factory comment also carries a hidden marker, so factory and
    owner comments are never confused (the decision reader relies on it).
  - *Failure kinds and circuit breakers*: CLI failures are classified from structured signals first (Claude's
    `rate_limit_event`, the result's API error status and kind, `api_retry` events), the CLI's error output second,
    never the model's answer: rate limit (pause until the reset), overload (short, growing pause), credits or spend
    cap (pause until reset, shown as `credits`), login (pause, alert), context window (fail over, no pause). A
    text-only limit seen in plain output pauses only on the second strike within 10 minutes; repeated limits grow the
    pause; a success closes the breaker.
  - *Durable event log*: every stage change, factory action on GitHub (labels, comments, closes, PRs) and pipeline
    warning is stored per issue in SQLite for 90 days; the timeline is built from it and survives restarts. PR
    creation is idempotent (an open PR for the branch is reused).
  - *Evidence in every PR*: an "Evidence" checklist (each Gate A check, the flake check, Gate B criteria met, the
    secret and supply-chain scan). New or changed tests must pass `FACTORY_TEST_REPEAT` (3) runs. Checkpoints are
    scanned for secrets before they leave the sandbox.
  - *Merge queue*: with `"mergeQueue": true` for a repo, PRs are added to GitHub's merge queue (`gh pr merge --auto`)
    and tracked as `merge_queued` until GitHub merges them. VerifyX needs its CI to run on `merge_group` (PR #1323)
    and the queue enabled on `main`.
  - *Egress allowlist* (opt-in): `docker compose --profile egress up -d` starts an allowlisting proxy
    (`docker/egress-proxy/allowlist`); set `FACTORY_WORKER_NETWORK=factory-egress` and
    `FACTORY_EGRESS_PROXY=http://egress-proxy:8888`, and workers reach only the agent CLIs, registries, GitHub and
    Cloudflare.
  - *Warm checkouts*: `FACTORY_WARM_POOL` (1) checkouts of main are kept ready, dependencies installed, and a new
    issue starts in one of them.
  - *Regression check for the factory*: `FACTORY_DRY_RUN=true` turns every GitHub write and push into a recorded
    no-op; `npm run eval:replay` replays `evals/replay-set.json` with real agents and gates and compares success
    rate and fix retries with `evals/replay-baseline.json` (`--update-baseline` to save one).
  - *Multi-machine groundwork*: each issue is leased in the state database (renewed every 30 minutes), so two
    processes never work the same issue. Running workers on several machines additionally needs a shared database
    (instead of the local SQLite file) and worktrees on the worker hosts; the event log and leases are the pieces
    that move over.
- **Reliability**:
  - *Same failure twice, stop*: every failure is fingerprinted (stage, check, normalised error); the same failure a
    second time, by any path, or 8 failures in total (`FACTORY_SAME_FAILURE_LIMIT`, `FACTORY_ISSUE_ATTEMPT_BUDGET`)
    stops the loop and posts one summary for your decision.
  - *Reconciliation* every 10 minutes fixes contradictory labels (queued + in progress with no pipeline, blocked
    labels on merged work, queued + deferred or waiting for approval); `GET /api/reconcile`.
  - *Agent answers*: an implementer answer without its JSON block gets one "only the JSON" re-ask on the same CLI.
    CLI version changes are flagged after each self-test.
  - *Your GitHub actions count at once*: webhooks for closed or relabelled issues refresh "Needs you" and Blocked,
    and your comment on a waiting issue is read as a decision right away.
  - *No double work*: one run per issue at a time; the same comment is never posted twice within 10 minutes.
  - *Usage limits*: a CLI that reports it is near its usage limit lowers parallelism until its window resets.
  - *Backups off the machine*: the daily backup is copied to a private repo (`FACTORY_BACKUP_REPO`) and checked
    weekly by opening every database and JSON file (`GET /api/health` shows the result).
  - *Host*: containers restart themselves; `scripts/install-windows-tasks.ps1` starts the factory at logon, runs
    self-update every 15 minutes and disables sleep on AC power; new work pauses below `FACTORY_MIN_FREE_GB` (10).
  - *Staged updates*: after a self-update the factory is watched for 30 minutes and rolled back automatically if it
    turns unhealthy or keeps erroring; a rolled-back commit is skipped until a newer one arrives.
  - *Switches* (`GET/POST /api/switches`): claims, coordinator, decisions, triage and reconcile can be turned off at
    runtime without a rebuild.
  - *Settings check*: `config/repos.json` is validated at every self-test (probe URLs, generated files, parking).
  - *Timeline*: every decision and Blocked card can show the issue's full history (`GET /api/issues/:n/timeline`).
  - *Nightly end-to-end*: `npm run e2e:sandbox` opens a trivial issue in a sandbox repo and checks it is built,
    merged and closed (`E2E_SANDBOX_REPO`).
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
