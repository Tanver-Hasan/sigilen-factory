# Sigilen Factory + CI Runner Auto-Start Bootstrap
# Triggered at Windows logon by the Sigilen-Factory-AutoStart scheduled task.
# Ensures Docker Desktop is running, waits for the engine to become ready, and
# guarantees flue-factory, cloudflared, and both sigilen-runner CI containers are Up.

$ErrorActionPreference = "Continue"
$LogDir = "C:\dev\sigilen-factory\.factory"
if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }
$LogFile = Join-Path $LogDir "autostart.log"

function Write-Log($msg) {
    $ts = (Get-Date).ToString("yyyy-MM-ddTHH:mm:ss")
    Add-Content -Path $LogFile -Value "[$ts] $msg"
}

Write-Log "Auto-start bootstrap triggered."

# 1. Start Docker Desktop if not already running
$dockerExe = "C:\Program Files\Docker\Docker\Docker Desktop.exe"
if (-not (Get-Process -Name "Docker Desktop" -ErrorAction SilentlyContinue)) {
    if (Test-Path $dockerExe) {
        Write-Log "Launching Docker Desktop..."
        Start-Process -FilePath $dockerExe -WindowStyle Minimized
    } else {
        Write-Log "ERROR: Docker Desktop not found at $dockerExe"
        exit 1
    }
}

# 2. Wait up to 3 minutes for the Docker daemon (WSL2) to accept requests
$ready = $false
for ($i = 0; $i -lt 36; $i++) {
    $null = docker info 2>$null
    if ($LASTEXITCODE -eq 0) {
        $ready = $true
        break
    }
    Start-Sleep -Seconds 5
}

if (-not $ready) {
    Write-Log "ERROR: Docker Engine did not become ready within 180s."
    exit 1
}
Write-Log "Docker Engine is ready."

# 3. Ensure Sigilen Factory (flue-factory + cloudflared sidecar) is running
$factoryCompose = "C:\dev\sigilen-factory\docker\docker-compose.yml"
if (Test-Path $factoryCompose) {
    Write-Log "Ensuring sigilen-factory stack (flue-factory + cloudflared) is up..."
    $composeDir = Split-Path $factoryCompose
    $defaultEnv = Join-Path (Split-Path $composeDir) ".env"
    $rawEnvFile = $env:FACTORY_ENV_FILE
    if (-not $rawEnvFile -and (Test-Path $defaultEnv)) {
        $match = Select-String -Path $defaultEnv -Pattern '^FACTORY_ENV_FILE=(.+)$' | Select-Object -Last 1
        if ($match) { $rawEnvFile = $match.Matches[0].Groups[1].Value.Trim().Trim('"', "'") }
    }
    $factoryEnv = if ($rawEnvFile) {
        if ([System.IO.Path]::IsPathRooted($rawEnvFile)) { $rawEnvFile } else { [System.IO.Path]::GetFullPath((Join-Path $composeDir $rawEnvFile)) }
    } else {
        $defaultEnv
    }
    $prevEnvFile = $env:FACTORY_ENV_FILE
    try {
        if (Test-Path $factoryEnv) { $env:FACTORY_ENV_FILE = $factoryEnv }
        $composeArgs = @("compose") + $(if (Test-Path $factoryEnv) { @("--env-file", $factoryEnv) } else { @() }) + @("-f", $factoryCompose, "up", "-d", "--no-recreate", "flue-factory", "cloudflared")
        docker @composeArgs 2>&1 | Out-String | ForEach-Object { Write-Log $_.Trim() }
    } finally {
        $env:FACTORY_ENV_FILE = $prevEnvFile
    }
}

# 4. Ensure Sigilen CI Runners are running (preserving multi-replica containers)
$runnerContainers = @(docker ps -a --filter "name=sigilen-runner" --format "{{.Names}}" 2>$null)
if ($runnerContainers.Count -gt 0) {
    Write-Log "Ensuring CI runner containers are started: $($runnerContainers -join ', ')"
    docker start $runnerContainers 2>&1 | Out-String | ForEach-Object { Write-Log $_.Trim() }
} elseif (Test-Path "C:\dev\sigilen-runner\docker-compose.yml") {
    Write-Log "No existing runner containers found; starting via docker-compose..."
    docker compose -f "C:\dev\sigilen-runner\docker-compose.yml" up -d --no-recreate 2>&1 | Out-String | ForEach-Object { Write-Log $_.Trim() }
}

Write-Log "Auto-start bootstrap completed."

