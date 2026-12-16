# Self-update the factory on this machine (run every 15 minutes from Task Scheduler).
# Updates only when the factory repo's main is ahead AND its CI passed; rebuilds, waits for /api/health,
# and rolls back to the previous commit if the new version is unhealthy. Skips when there are local edits.
param(
  [string]$HealthUrl = "http://localhost:$(if ($env:PORT) { $env:PORT } else { '3000' })/api/health",
  [int]$HealthTimeoutSec = 180
)
$ErrorActionPreference = "Stop"
Set-Location (Resolve-Path "$PSScriptRoot\..")
$compose = @("compose", "--env-file", ".env", "-f", "docker/docker-compose.yml")

$watch = Join-Path ([System.IO.Path]::GetTempPath()) "sigilen-factory-update-watch"
$bad = Join-Path ([System.IO.Path]::GetTempPath()) "sigilen-factory-bad-shas"
if (git status --porcelain) { Write-Output "self-update: local changes present; commit or stash them first. Skipping."; exit 0 }

# Staged rollout: for FACTORY_UPDATE_WATCH_MIN (120) minutes after an update, watch health and real work; roll back on
# failure, repeated errors, or when the new version blocks work through the factory's own fault (update canary).
$watchMin = if ($env:FACTORY_UPDATE_WATCH_MIN) { [int]$env:FACTORY_UPDATE_WATCH_MIN } else { 120 }
if (Test-Path $watch) {
  $prevSha, $newSha, $at = (Get-Content $watch).Split(" ")
  if (([DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - [int64]$at) -lt ($watchMin * 60)) {
    $failing = $false
    try {
      $h = Invoke-RestMethod -TimeoutSec 5 $HealthUrl
      $worst = ($h.watchdog.errors | ForEach-Object { $_.count } | Measure-Object -Maximum).Maximum
      if (-not $h.ok -or $worst -ge 3) { $failing = $true }
      $canaryUrl = ($HealthUrl -replace '/api/health$', '') + "/api/metrics/update-canary?since=$at"
      $canary = Invoke-RestMethod -TimeoutSec 5 $canaryUrl -ErrorAction SilentlyContinue
      if ($canary -and $canary.healthy -eq $false) { $failing = $true }
    } catch { $failing = $true }
    if ($failing) {
      Write-Output "self-update: $($newSha.Substring(0,9)) is failing after the update; rolling back to $($prevSha.Substring(0,9))"
      Add-Content $bad $newSha; Remove-Item $watch
      git reset --keep $prevSha
      docker @compose build flue-factory
      docker @compose up -d flue-factory
      exit 4
    }
    exit 0
  }
  Remove-Item $watch
}

git fetch --quiet origin main
$local = (git rev-parse HEAD).Trim()
$remote = (git rev-parse origin/main).Trim()
if ($local -eq $remote) { exit 0 }
if ((Test-Path $bad) -and ((Get-Content $bad) -contains $remote)) { Write-Output "self-update: $($remote.Substring(0,9)) was rolled back before; waiting for a newer commit."; exit 0 }

$slug = ((git remote get-url origin) -replace '^.*github\.com[:/]', '' -replace '\.git$', '')
$ciOk = gh api "repos/$slug/commits/$remote/check-runs" --jq '[.check_runs[].conclusion] | (length > 0 and all(. == "success" or . == "skipped" or . == "neutral"))'
# GitHub sometimes refuses to start CI at all (billing / spending limit). Then verify the commit on this machine
# instead: typecheck, tests and build in a Node container (no Node on Windows, no GitHub minutes). A commit that fails
# is skipped until a newer one arrives; one that passed is not re-checked. FACTORY_SELF_UPDATE_LOCAL_CHECKS=off disables.
$verified = Join-Path ([System.IO.Path]::GetTempPath()) "sigilen-factory-verified-sha"
if ($ciOk -ne "true" -and $env:FACTORY_SELF_UPDATE_LOCAL_CHECKS -ne "off") {
  if ((Test-Path $verified) -and ((Get-Content $verified) -eq $remote)) { $ciOk = "true" }
  else {
    $failedRuns = @(gh api "repos/$slug/commits/$remote/check-runs" --jq '.check_runs[] | select(.conclusion == "failure") | .id')
    $refused = $false
    foreach ($id in $failedRuns) {
      $msgs = gh api "repos/$slug/check-runs/$id/annotations" --jq '.[].message'
      if ($msgs -match 'spending limit|payments have failed|job was not started') { $refused = $true }
    }
    if ($refused) {
      Write-Output "self-update: GitHub did not run CI on $($remote.Substring(0,9)) (billing); running the checks locally in Docker"
      # A plain copy of the commit (git archive, no .git), checked in a fresh Node container. The test repos the suite
      # creates are owned by the container user, so git's ownership check is relaxed inside the container only.
      $tmp = Join-Path ([System.IO.Path]::GetTempPath()) "sigilen-factory-verify"
      if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
      New-Item -ItemType Directory $tmp | Out-Null
      git archive --format=tar -o "$tmp.tar" $remote
      tar -xf "$tmp.tar" -C $tmp
      try {
        docker run --rm -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e "GIT_CONFIG_VALUE_0=*" -e GIT_AUTHOR_NAME=sigilen-factory -e GIT_AUTHOR_EMAIL=factory@localhost -e GIT_COMMITTER_NAME=sigilen-factory -e GIT_COMMITTER_EMAIL=factory@localhost -v "${tmp}:/app" -w /app node:26-bookworm sh -c "npm ci --no-audit --no-fund && npm run typecheck && npm test && npm run build"
        if ($LASTEXITCODE -eq 0) { $ciOk = "true"; Set-Content $verified $remote; Write-Output "self-update: local checks passed on $($remote.Substring(0,9))" }
        else { Add-Content $bad $remote; Write-Output "self-update: local checks failed on $($remote.Substring(0,9)); waiting for a newer commit" }
      } finally { Remove-Item -Recurse -Force $tmp, "$tmp.tar" -ErrorAction SilentlyContinue }
    }
  }
}
if ($ciOk -ne "true") { Write-Output "self-update: CI has not passed on $($remote.Substring(0,9)) yet. Waiting."; exit 0 }

# Never cut off agent work: wait while pipelines are mid-run (at most 2 hours, then update anyway).
$marker = Join-Path ([System.IO.Path]::GetTempPath()) "sigilen-factory-self-update-busy"
try { $h = Invoke-RestMethod -TimeoutSec 5 $HealthUrl } catch { $h = $null }
if ($h -and $h.busy -gt 0) {
  if (-not (Test-Path $marker)) { Set-Content $marker (Get-Date).ToString("o") }
  if (((Get-Date) - [datetime](Get-Content $marker)).TotalMinutes -lt 120) { Write-Output "self-update: $($h.busy) pipeline(s) mid-run; updating when they finish."; exit 0 }
}
Remove-Item $marker -ErrorAction SilentlyContinue

function Deploy([string[]]$changed) {
  if ($changed -match '^docker/Dockerfile\.worker$') { docker build -f docker/Dockerfile.worker -t sigilen-factory-worker:latest . }
  docker @compose build flue-factory
  docker @compose up -d flue-factory
}
function Healthy() {
  $deadline = (Get-Date).AddSeconds($HealthTimeoutSec)
  while ((Get-Date) -lt $deadline) {
    try { if ((Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 $HealthUrl).StatusCode -eq 200) { return $true } } catch {}
    Start-Sleep -Seconds 10
  }
  return $false
}

$changed = git diff --name-only $local $remote
git merge --ff-only --quiet origin/main
Deploy $changed
if (Healthy) {
  Write-Output "self-update: now on $($remote.Substring(0,9)) (watching for $watchMin minutes)"
  Set-Content $watch "$local $remote $([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())"
  exit 0
}

Write-Output "self-update: $($remote.Substring(0,9)) is unhealthy; rolling back to $($local.Substring(0,9))"
Add-Content $bad $remote
git reset --keep $local
Deploy $changed
if (Healthy) { exit 2 } else { Write-Output "self-update: rollback is unhealthy too; check the logs"; exit 3 }
