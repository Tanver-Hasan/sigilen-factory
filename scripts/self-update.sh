#!/usr/bin/env bash
# Self-update the factory on this machine (cron: */15 * * * *). Updates only when main is ahead AND its CI
# passed; rebuilds, waits for /api/health, and rolls back if the new version is unhealthy. Skips local edits.
set -euo pipefail
cd "$(dirname "$0")/.."
HEALTH_URL="${HEALTH_URL:-http://localhost:${PORT:-3000}/api/health}"
COMPOSE=(docker compose --env-file .env -f docker/docker-compose.yml)

[ -z "$(git status --porcelain)" ] || { echo "self-update: local changes present; skipping"; exit 0; }
git fetch --quiet origin main
local_sha=$(git rev-parse HEAD); remote_sha=$(git rev-parse origin/main)
[ "$local_sha" != "$remote_sha" ] || exit 0
slug=$(git remote get-url origin | sed -E 's#^.*github\.com[:/]##; s#\.git$##')
ci_ok=$(gh api "repos/$slug/commits/$remote_sha/check-runs" --jq '[.check_runs[].conclusion] | (length > 0 and all(. == "success" or . == "skipped" or . == "neutral"))')
[ "$ci_ok" = "true" ] || { echo "self-update: CI has not passed on ${remote_sha:0:9} yet"; exit 0; }

# Never cut off agent work: wait while pipelines are mid-run (at most 2 hours, then update anyway).
marker="${TMPDIR:-/tmp}/verifyx-factory-self-update-busy"
busy=$(curl -fsS -m 5 "$HEALTH_URL" 2>/dev/null | sed -nE 's/.*"busy":([0-9]+).*/\1/p')
if [ "${busy:-0}" -gt 0 ]; then
  [ -f "$marker" ] || date +%s > "$marker"
  if [ $(( $(date +%s) - $(cat "$marker") )) -lt 7200 ]; then echo "self-update: $busy pipeline(s) mid-run; updating when they finish"; exit 0; fi
fi
rm -f "$marker"

deploy() {
  if git diff --name-only "$local_sha" "$remote_sha" | grep -qx 'docker/Dockerfile.worker'; then
    docker build -f docker/Dockerfile.worker -t verifyx-factory-worker:latest .
  fi
  "${COMPOSE[@]}" build flue-factory && "${COMPOSE[@]}" up -d flue-factory
}
healthy() {
  for _ in $(seq 1 18); do curl -fsS -m 5 "$HEALTH_URL" >/dev/null 2>&1 && return 0; sleep 10; done
  return 1
}

git merge --ff-only --quiet origin/main
deploy
if healthy; then echo "self-update: now on ${remote_sha:0:9}"; exit 0; fi
echo "self-update: ${remote_sha:0:9} is unhealthy; rolling back to ${local_sha:0:9}"
git reset --keep "$local_sha"
deploy
healthy && exit 2 || { echo "self-update: rollback is unhealthy too"; exit 3; }
