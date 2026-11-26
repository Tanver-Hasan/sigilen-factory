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
- **Near-\$0 marginal token spend:** Only the thin `FactoryDirector` coordinator uses a lightweight API model (`claude-haiku-4-5`, or any Pi-supported/Ollama model). All multi-turn coding, test fixing, and independent code review run inside Docker via your flat-rate **Claude Code** + **Cursor CLI** subscriptions (with automatic rate-limit failover).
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

## Quick Start — Option A: Docker Compose (WSL2 / Docker Desktop)

Run inside your **WSL2 Ubuntu** terminal on native Linux ext4 (e.g. `~/verifyx-factory`, **never** `/mnt/c/...`).

### 1. Configure environment & sync GitHub labels
```bash
cp .env.example .env
# Edit .env: set GH_TOKEN + ANTHROPIC_API_KEY (for lightweight Haiku Director)
# Optional: set GITHUB_WEBHOOK_SECRET and FACTORY_API_TOKEN

# Preview an Epic's exact task queue (100% read-only)
node src/cli.mjs plan --repo VerifyX --epic 541

# Create the factory:* labels once on the repo
node src/cli.mjs labels --repo VerifyX
```

### 2. Build the worker image & authenticate Claude + Cursor once
```bash
docker compose -f docker/docker-compose.yml --profile setup build worker-shell
docker compose -f docker/docker-compose.yml --profile setup run --rm worker-shell

# Inside the container (saved in the persistent `verifyx-factory-agent-auth` volume):
claude login
agent login
exit
```

### 3. Start the Flue 2.3 Control Plane + Web UI
```bash
FACTORY_REPO=VerifyX FACTORY_EPIC=541 \
  docker compose -f docker/docker-compose.yml up -d --build flue-factory

# Open the local Control UI in your browser:
#   http://127.0.0.1:3000
#
# Follow logs:
docker compose -f docker/docker-compose.yml logs -f flue-factory
```

---

## Quick Start — Option B: Kubernetes (Docker Desktop K8s / k3s)

Deploys the rootless **Flue 2.3 Deployment + Service** with persistent PVCs for SQLite WAL, warm repos, pnpm store, and CLI auth (no Docker socket required inside K8s).

```bash
# 1. Build the unified worker+Flue image locally
docker build -f docker/Dockerfile.worker -t verifyx-factory-worker:latest .

# 2. Deploy namespace, PVCs, ConfigMap, Deployment, and Service
kubectl apply -k k8s/

# 3. Create the scoped secrets
kubectl -n verifyx-factory create secret generic verifyx-factory-secrets \
  --from-literal=GH_TOKEN="ghp_your_scoped_token" \
  --from-literal=ANTHROPIC_API_KEY="sk-ant-your-key" \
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

## Development & Verification

```bash
npm run typecheck   # tsc --noEmit
npm test            # node --test test/*.test.mjs
npm run build       # vite build (produces dist/server.mjs)
npm run dev         # local Vite + Flue dev server (http://localhost:5173)
```
