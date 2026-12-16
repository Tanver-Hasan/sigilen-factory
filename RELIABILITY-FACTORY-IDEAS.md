# Ideas: a truly reliable software factory

Captured 2026-11-28 from operational pain on Sigilen issues (#1129, #1157) and from
harness / SE-factory research ([Harness Engineering](https://arize.com/resources/harness-engineering/),
[SE Factory](https://arxiv.org/abs/2611.21623), durable agent-factory patterns).

**Principle:** treat every agent turn as disposable; treat every verified artifact as durable.
Resume from validated handoffs and content hashes — never from conversation memory.

## Already in good shape (keep)

- Deterministic Gate A, cross-model Gate B, wiring check, doom-loop breaker
- Checkpoints (`factory-checkpoint/issue-N`), SQLite leases, orphan lease / durable-run cleanup on boot
- Durable owner-decision, after-merge, PR Pilot, and issue-pipeline workflows (incl. v2 finer steps where enabled)
- Webhook wakeups, stuck-stage alerts, kind routing, nightly E2E sandbox
- Failure classification / circuit breakers for CLI rate limits and auth

## Failure modes still seen in production

| Failure | Why it hurts |
| --- | --- |
| Redeploy / compose rebuild kills CLI mid-turn | Agents are processes; coarse workflow steps do not reattach them |
| Worktree tip equals `main` while state says implemented | Checkpoint restore used to skip on resumed empty trees |
| Stale Mission Control “Details” after Gate A pass | `reason` merged across stage transitions |
| Wiring check false positives on in-module helpers | Burned Gate B cycles (#1157); partially fixed |
| Slot / priority races | `approved` lost to other `implementing`; refill runs without `issueNumber` |
| Real Gate B product defects | Correctness — needs sealed candidates + regression gates, not more retries |

---

## Roadmap (priority order)

### 1. Deploy without murdering in-flight work — **P0**

- Drain: stop new claims → wait for workers or migrate leases → then swap the server image
- Or soft-restart: recycle HTTP only; leave worker containers under a supervisor tied to the issue lease
- Normal updates must not be `docker compose up --build` on a hot factory

### 2. Content-addressed checkpoints — **P0**

- Bind each stage to `hash(changed files + untracked + tool/runtime versions)`, not git status labels
- Reject resume when hash ≠ recorded evidence
- Push checkpoint **before** marking `implCompleted` / `gate_a_passed`
- Empty tree + `implCompleted` ⇒ restore is mandatory (started)

### 3. Finer durable issue steps — **P0/P1**

Target steps (each `"use step"`, worktree content-hash in the handoff):

1. `implement` — seal diff + checkpoint; stop when implementation is recorded  
2. `gate_a`  
3. `gate_b` (or `gate_b_rework`)  
4. `fix` (only when Gate B failed)  
5. `publish` — commit / PR  

Crash mid–Gate B must not re-run implement. `workflows/issue-pipeline-v2.ts` already splits implement / Gate A /
verify-and-publish; next cut is Gate B vs fix vs publish as their own steps.

### 4. Idempotent external effects — **P1**

- Key every GitHub comment, label, PR open, and status by `(issue, stage, attempt)`
- After crash: reconcile (“PR already exists”) before retrying; never blind double-post

### 5. Candidate sealing for Gate B — **P1**

- After Gate A pass: freeze candidate SHA (or checkpoint SHA)
- Fixer creates candidate N+1 and invalidates prior Gate B / tests / approvals
- Stops PASS-on-A / FAIL-on-slightly-different-B thrash

### 6. Smarter admission and priority — **P1**

Priority: `gate_b_rework` > `gate_a_passed` > interrupted `implementing` with checkpoint > fresh `approved` > new backlog.

- Refill / shepherd must not consume a coding slot without an `issueNumber`
- Owner Resume preempts lowest-priority work, or uses a reserved overflow slot (`FACTORY_CONCURRENCY` + 1)

### 7. Truthful Mission Control — **P1**

- `reason` is stage-scoped; clear on every forward transition (partially done)
- Live card = pipeline phase + worker, not the last blocked blob
- Surface `checkpointSha`, durable run id, evidence valid/stale

### 8. Split harness fail vs product fail — **P1**

Extend classification with: `worktree_missing`, `checkpoint_restore_failed`, `deploy_interrupt`.

- Auto-resume harness fails  
- Escalate product fails with a frozen defect list (what #1157 needed)

### 9. Acceptance the implementer cannot quietly weaken — **P2**

- Issue AC → eval/fixture owned by verifier or a locked path
- Expand E2E sandbox to one golden issue per reliability class: wiring, multi-package, Gate B rework, resume-after-restart

### 10. Factory plant metrics — **P2**

Per stage: success rate, median time, restart-caused aborts, checkpoint restore hit rate, false Gate B blocks, slot wait time.

- Alert when restart-abort rate spikes — that is the reliability KPI, not “PRs merged”

---

## Suggested build sequence

1. Deploy safety (drain / don’t kill workers)  
2. Mandatory checkpoint restore + content hash  
3. Split verify into durable steps (issue-pipeline v2)  
4. Admission priority + owner preempt  
5. Candidate seal + harness/product failure split  

## References

- Internal incidents: #1129 (stale Gate A reason), #1157 (wiped worktree, wiring false positives, bookmark defects)
- Arize — Harness Engineering (resumable units, content fingerprints)
- arXiv:2611.21623 — Software Engineering Factory (validated handoffs, black-box acceptance)
- Durable agent-factory patterns — seal candidates before verify; do not blind-retry ambiguous CLI outcomes
