# Register the factory's Windows scheduled tasks (run once, from an elevated PowerShell in the factory folder):
#  - "Sigilen Factory - start": at logon, start Docker's containers (they also restart themselves: restart: unless-stopped)
#  - "Sigilen Factory - self-update": every 15 minutes, scripts\self-update.ps1 (update, health check, 30-minute watch, rollback)
# Also set Docker Desktop to "Start when you sign in", and keep Windows from sleeping while the factory runs.
$ErrorActionPreference = "Stop"
$root = (Resolve-Path "$PSScriptRoot\..").Path
$user = "$env:USERDOMAIN\$env:USERNAME"

$start = New-ScheduledTaskAction -Execute "docker" -Argument "compose --env-file .env -f docker/docker-compose.yml up -d" -WorkingDirectory $root
Register-ScheduledTask -TaskName "Sigilen Factory - start" -Action $start -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $user) -Settings (New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 2)) -Force | Out-Null

$update = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$root\scripts\self-update.ps1`"" -WorkingDirectory $root
$every15 = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 15)
Register-ScheduledTask -TaskName "Sigilen Factory - self-update" -Action $update -Trigger $every15 -Settings (New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30)) -Force | Out-Null

# Keep the machine awake on AC power (the factory works overnight).
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
Write-Output "Registered 'Sigilen Factory - start' and 'Sigilen Factory - self-update'; sleep on AC power disabled."
