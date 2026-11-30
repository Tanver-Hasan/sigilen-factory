#!/usr/bin/env bash
# Self-update the factory on this machine (cron: */15 * * * *). Updates only when main is ahead AND its CI
# passed; rebuilds, waits for /api/health, and rolls back if the new version is unhealthy. Skips local edits.
set -euo pipefail
cd "$(dirname "$0")/.."
HEALTH_URL="${HEALTH_URL:-http://localhost:${PORT:-3000}/api/health}"
COMPOSE=(docker compose --env-file .env -f docker/docker-compose.yml)

watch="${TMPDIR:-/tmp}/verifyx-factory-update-watch"
bad="${TMPDIR:-/tmp}/verifyx-factory-bad-shas"
[ -z "$(git status --porcelain)" ] || { echo "self-update: local changes present; skipping"; exit 0; }

# Staged rollout: for FACTORY_UPDATE_WATCH_MIN (120) minutes after an update, watch health and real work; roll back on
# failure, repeated errors, or when the new version blocks work through the factory's own fault (update canary).
if [ -f "$watch" ]; then
  read -r prev_sha new_sha at < "$watch"
  if [ $(( $(date +%s) - at )) -lt $(( ${FACTORY_UPDATE_WATCH_MIN:-120} * 60 )) ]; then
    body=$(curl -fsS -m 5 "$HEALTH_URL" 2>/dev/null || echo "")
    worst=$(printf '%s' "$body" | grep -o '"count":[0-9]*' | cut -d: -f2 | sort -n | tail -1)
    canary=$(curl -fsS -m 5 "${HEALTH_URL%/api/health}/api/metrics/update-canary?since=$at" 2>/dev/null || echo "")
    if [ -z "$body" ] || ! printf '%s' "$body" | grep -q '"ok":true' || [ "${worst:-0}" -ge 3 ] || printf '%s' "$canary" | grep -q '"healthy":false'; then
      echo "self-update: ${new_sha:0:9} is failing after the update; rolling back to ${prev_sha:0:9}"
      echo "$new_sha" >> "$bad"; rm -f "$watch"
      git reset --keep "$prev_sha"
      "${COMPOSE[@]}" build flue-factory && "${COMPOSE[@]}" up -d flue-factory
      exit 4
    fi
    exit 0
  fi
  rm -f "$watch"
fi

git fetch --quiet origin main
local_sha=$(git rev-parse HEAD); remote_sha=$(git rev-parse origin/main)
[ "$local_sha" != "$remote_sha" ] || exit 0
if [ -f "$bad" ] && grep -qx "$remote_sha" "$bad"; then echo "self-update: ${remote_sha:0:9} was rolled back before; waiting for a newer commit"; exit 0; fi
slug=$(git remote get-url origin | sed -E 's#^.*github\.com[:/]##; s#\.git$##')
ci_ok=$(gh api "repos/$slug/commits/$remote_sha/check-runs" --jq '[.check_runs[].conclusion] | (length > 0 and all(. == "success" or . == "skipped" or . == "neutral"))')
# GitHub sometimes refuses to start CI at all (billing / spending limit): then verify the commit here instead, in a
# Node container (same as scripts/self-update.ps1). FACTORY_SELF_UPDATE_LOCAL_CHECKS=off disables.
verified="${TMPDIR:-/tmp}/verifyx-factory-verified-sha"
if [ "$ci_ok" != "true" ] && [ "${FACTORY_SELF_UPDATE_LOCAL_CHECKS:-auto}" != "off" ]; then
  if [ "$(cat "$verified" 2>/dev/null)" = "$remote_sha" ]; then
    ci_ok=true
  else
    refused=false
    for id in $(gh api "repos/$slug/commits/$remote_sha/check-runs" --jq '.check_runs[] | select(.conclusion == "failure") | .id'); do
      if gh api "repos/$slug/check-runs/$id/annotations" --jq '.[].message' | grep -qE 'spending limit|payments have failed|job was not started'; then refused=true; fi
    done
    if [ "$refused" = "true" ]; then
      echo "self-update: GitHub did not run CI on ${remote_sha:0:9} (billing); running the checks locally in Docker"
      tmp="${TMPDIR:-/tmp}/verifyx-factory-verify"
      rm -rf "$tmp"; mkdir -p "$tmp"
      git archive "$remote_sha" | tar -x -C "$tmp"
      if docker run --rm -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e "GIT_CONFIG_VALUE_0=*" -e GIT_AUTHOR_NAME=verifyx-factory -e GIT_AUTHOR_EMAIL=factory@localhost -e GIT_COMMITTER_NAME=verifyx-factory -e GIT_COMMITTER_EMAIL=factory@localhost -v "$tmp:/app" -w /app node:26-bookworm sh -c "npm ci --no-audit --no-fund && npm run typecheck && npm test && npm run build"; then
        ci_ok=true; echo "$remote_sha" > "$verified"; echo "self-update: local checks passed on ${remote_sha:0:9}"
      else
        echo "$remote_sha" >> "$bad"; echo "self-update: local checks failed on ${remote_sha:0:9}; waiting for a newer commit"
      fi
      rm -rf "$tmp"
    fi
  fi
fi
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
if healthy; then echo "self-update: now on ${remote_sha:0:9} (watching for ${FACTORY_UPDATE_WATCH_MIN:-120} minutes)"; echo "$local_sha $remote_sha $(date +%s)" > "$watch"; exit 0; fi
echo "self-update: ${remote_sha:0:9} is unhealthy; rolling back to ${local_sha:0:9}"
echo "$remote_sha" >> "$bad"
git reset --keep "$local_sha"
deploy
healthy && exit 2 || { echo "self-update: rollback is unhealthy too"; exit 3; }
