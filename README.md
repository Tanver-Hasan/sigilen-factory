# verifyx-factory

Autonomous, containerized software factory orchestrator for the VerifyX repositories (`VerifyX`, `verifyx-agentd`, `verifyx-playground`, `verifyx-www`).

Designed for **maximum flexibility and near-\$0 marginal cost** using your existing stack:
- **Claude Code CLI + Cursor CLI** (flat-rate subscriptions with automatic rate-limit failover)
- **Docker** (ephemeral sandboxed workers, kernel-enforced `:ro` mounts for Independent Verification, warm WSL2 ext4 volumes)
- **Kubernetes** (rootless `CronJob` manifests with `concurrencyPolicy: Forbid` and CPU/RAM caps)
- **VMware Workstation Pro self-hosted GitHub Actions runner** (`Verify / Checks` at \$0 CI cost)
- **Devin Review + Cursor** automated PR review thread shepherding

---

## Closed-Loop Workflow

1. **PR Shepherd (first on every pass):** Checks open `factory/issue-*` PRs for CI (`Verify / Checks`) and unresolved review threads (Devin Review, Cursor, human). Fixes genuine bugs with regression tests, replies/resolves threads, and either **auto-merges low-risk PRs** or parks high-risk PRs at `factory:ready-for-review`.
2. **Epic Scheduler (0 LLM tokens):** Queries GitHub GraphQL for an Epic's native sub-issues, skips `needs-owner-approval`, `factory:blocked`, open PRs, and issues with open `## Dependencies`, then orders by `phase-0..3` → `priority:P0..P3`.
3. **Isolated Implementer:** Claims the issue (`factory:in-progress`), opens a fresh `git worktree`, and runs Claude Code CLI (automatic failover → Cursor CLI on rate limit). Hits an `AGENTS.md` hard stop? Escalates with `needs-owner-approval`, cleans up, and moves to the next subtask.
4. **Gate A (Deterministic Checks, 0 LLM tokens):** Verifies no forbidden CI/baseline files were tampered with, then runs the repo's exact verification suite locally (mirroring `.github/workflows/verify.yml` for `VerifyX`, `gofmt`/`go vet`/`go test -race`/cross-build for `verifyx-agentd`, `typecheck`/`test`/`lint`/`fmt:check`/`build` for `playground` & `www`). Failures bounce to a fast Fixer (capped at 3 retries).
5. **Gate B (Independent Read-Only Verifier):** Launches a **fresh container mounted read-only (`:ro`)** with a different session/driver (Cursor CLI by default; failover → Claude) to audit `git diff origin/main...HEAD` against every Acceptance Criterion. Fails closed on any unmet criterion or `major`/`blocker` defect (capped at 2 rework cycles).
6. **Commit, Push, PR & Loop:** Opens a PR (`Closes #<N>`) with Gate A + Gate B evidence, cleans up the worktree, and continues to the next unblocked subtask.

---

## Merge Policy (Both Modes Built In)

Controlled by `FACTORY_MERGE_POLICY` (`.env` or `k8s/configmap.yaml`):

- **`auto-low-risk` (default):** Auto-merges (squash) **only** when ALL are true:
  1. `Verify / Checks` CI is green, Independent Verifier passed, and 0 unresolved review threads remain.
  2. Issue carries a low-risk label (`documentation`, `test`, `chore`) or `priority:P3`, and NO high-risk label (`security`, `priority:P0`, `priority:P1`, `vault`, `signer`, `control-plane`, `rbac`, `pricing-billing`).
  3. **Path override (fail closed):** Diff touches **zero** sensitive paths (`migrations/`, `packages/vault/`, `packages/signer/`, `packages/control-plane/`, `packages/server/`, `wrangler*`, `pnpm-lock.yaml`, `.github/`, `infra/`).
  4. Diff is ≤ 12 files and ≤ 400 changed lines.
  - Everything else parks at `factory:ready-for-review` for your 1-click merge while the factory moves straight to the next independent subtask.
- **`human-only`:** Every verified PR parks at `factory:ready-for-review` (never auto-merges).

---

## Quick Start — Option A: Docker Compose (WSL2 / Docker Desktop)

Run inside your **WSL2 Ubuntu** terminal (keep this repo on native Linux ext4, e.g. `~/verifyx-factory`, **not** `/mnt/c/...`).

### 1. Configure environment & sync GitHub labels
```bash
cp .env.example .env
# Edit .env and set GH_TOKEN (scoped to repos/issues/PRs — never include Cloudflare secrets)

# Preview an Epic's exact task queue (100% read-only)
node src/cli.mjs plan --repo VerifyX --epic 541

# Create the factory:* labels once on the repo
node src/cli.mjs labels --repo VerifyX
```

### 2. Build the worker image & authenticate Claude + Cursor once
```bash
docker compose -f docker/docker-compose.yml --profile setup build worker-shell
docker compose -f docker/docker-compose.yml --profile setup run --rm worker-shell

# Inside the container (saved to the persistent `verifyx-factory-agent-auth` volume):
claude login
agent login
exit
```

### 3. Run the factory
```bash
# Run on Epic #541 (Invitations) continuously:
FACTORY_REPO=VerifyX FACTORY_EPIC=541 \
  docker compose -f docker/docker-compose.yml up -d --build orchestrator

# Follow structured JSON logs:
docker compose -f docker/docker-compose.yml logs -f orchestrator
```

---

## Quick Start — Option B: Kubernetes (Docker Desktop K8s / k3s)

Each CronJob run executes as an isolated, rootless Pod (`concurrencyPolicy: Forbid`, no Docker socket required).

```bash
# 1. Build the worker image locally (Docker Desktop K8s shares the local image cache)
docker build -f docker/Dockerfile.worker -t verifyx-factory-worker:latest .

# 2. Deploy namespace, PVCs, ConfigMap, and CronJob
kubectl apply -k k8s/

# 3. Create the scoped GitHub token Secret
kubectl -n verifyx-factory create secret generic verifyx-factory-secrets \
  --from-literal=GH_TOKEN="ghp_your_scoped_token"

# 4. One-time Claude + Cursor CLI login into the persistent auth PVC
kubectl apply -f k8s/pod-auth-setup.yaml
kubectl -n verifyx-factory wait --for=condition=Ready pod/factory-auth-setup --timeout=60s
kubectl -n verifyx-factory exec -it factory-auth-setup -- bash
# inside pod: `claude login` and `agent login`, then exit
kubectl delete -f k8s/pod-auth-setup.yaml

# 5. Trigger an immediate pass (or let the */10 CronJob run)
kubectl -n verifyx-factory create job --from=cronjob/verifyx-factory-runner pilot-run
kubectl -n verifyx-factory logs -f job/pilot-run
```

---

## CLI Reference

| Command | Description |
|---|---|
| `node src/cli.mjs plan --repo VerifyX --epic 1128` | Read-only dry-run of eligible & skipped subtasks |
| `node src/cli.mjs labels --repo VerifyX` | Create/sync `factory:*` labels on the repository |
| `node src/cli.mjs run --repo VerifyX --epic 541 --max 3` | Run one bounded factory pass (shepherd + up to 3 subtasks) |
| `node src/cli.mjs run --repo VerifyX --epic 541 --loop` | Continuous polling loop |
| `node src/cli.mjs shepherd --repo VerifyX` | Only inspect open factory PRs (CI, Devin/Cursor reviews, merge/park) |
| `node src/cli.mjs status` | Show local checkpoints and driver rate-limit cooldowns |
| `node src/cli.mjs reset --repo VerifyX --issue 1137` | Clear local state for one issue |

## Testing
```bash
npm test
```
