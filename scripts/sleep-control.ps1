<#
.SYNOPSIS
  Toggle VerifyX Factory no-sleep / lock-mode keep-awake protection on Windows.

.EXAMPLE
  .\scripts\sleep-control.ps1 -KeepAwake    # Prevent automatic sleep (default)
  .\scripts\sleep-control.ps1 -AllowSleep   # Approve sleep (stops keep-awake & restores 10m AC / 4m DC sleep)
  .\scripts\sleep-control.ps1 -Status       # Show current power settings and keep-awake task state
#>
param(
    [switch]$KeepAwake,
    [switch]$AllowSleep,
    [switch]$Status
)

$TaskName = "VerifyX-Factory-KeepAwake"
$ScriptPath = Join-Path $PSScriptRoot "keep-awake.ps1"

if ($Status) {
    Write-Host "=== Scheduled Task ($TaskName) ==="
    Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue |
        Select-Object TaskName, State | Format-Table -AutoSize
    Write-Host "=== Active Power Scheme & Sleep Timeouts ==="
    powercfg /getactivescheme
    powercfg /q SCHEME_CURRENT SUB_SLEEP STANDBYIDLE
    Write-Host "=== Active Power Requests ==="
    powercfg /requests 2>&1
    exit 0
}

if ($AllowSleep) {
    Write-Host "Approving sleep: stopping $TaskName and restoring AC=10m / DC=4m standby..."
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Disable-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue | Out-Null
    Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
        Where-Object { $_.CommandLine -like "*keep-awake.ps1*" } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    powercfg /change standby-timeout-ac 10
    powercfg /change standby-timeout-dc 4
    Write-Host "Done. Sleep is now allowed."
    exit 0
}

# Default: KeepAwake
Write-Host "Configuring Windows to never sleep (AC & DC) while allowing display off in Lock mode..."
powercfg /change standby-timeout-ac 0
powercfg /change standby-timeout-dc 0
powercfg /change hibernate-timeout-ac 0
powercfg /change hibernate-timeout-dc 0
powercfg /change disk-timeout-ac 0
powercfg /change disk-timeout-dc 0

$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$ScriptPath`""
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Days 0) `
    -MultipleInstances IgnoreNew `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Description "Keeps Windows awake in Lock mode so VerifyX Factory, Docker, and cloudflared run uninterrupted." -Force | Out-Null
Enable-ScheduledTask -TaskName $TaskName | Out-Null
Start-ScheduledTask -TaskName $TaskName
Write-Host "Keep-awake enabled and running ($TaskName). Run '.\scripts\sleep-control.ps1 -AllowSleep' to approve sleep."

