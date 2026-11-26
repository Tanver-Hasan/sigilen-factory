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

## Quick Start — Option A: Docker Desktop on Windows (PowerShell)

No Docker install inside WSL (and no host Node/`gh` install) is needed. All repos, worktrees, `pnpm` store, SQLite WAL DB, and CLI logins live inside **Docker named volumes** (stored on Docker Desktop's fast internal Linux ext4 filesystem, never slow Windows NTFS).

### 1. Clone & configure `.env` (PowerShell)
```powershell
git clone https://github.com/Tanver-Hasan/verifyx-factory.git C:\dev\verifyx-factory
cd C:\dev\verifyx-factory
Copy-Item .env.example .env
# Edit .env: set GH_TOKEN, ANTHROPIC_API_KEY (for lightweight Haiku Director),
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
  --from-literal=ANTHROPIC_API_KEY="sk-ant-your-key" `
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

## Development & Verification

```bash
npm run typecheck   # tsc --noEmit
npm test            # node --test test/*.test.mjs
npm run build       # vite build (produces dist/server.mjs)
npm run dev         # local Vite + Flue dev server (http://localhost:5173)
```
