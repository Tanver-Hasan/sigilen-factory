# Sigilen Factory Keep-Awake Daemon
# Holds ES_CONTINUOUS | ES_SYSTEM_REQUIRED so Windows (including S0 Modern Standby
# and Lock Screen mode) never sleeps automatically while allowing the display to
# turn off normally. Stop this task via scripts/sleep-control.ps1 -AllowSleep
# whenever you want to approve sleep.

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class PowerKeepAwake {
    [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    public static extern uint SetThreadExecutionState(uint esFlags);

    public const uint ES_CONTINUOUS       = 0x80000000;
    public const uint ES_SYSTEM_REQUIRED  = 0x00000001;
    public const uint ES_AWAYMODE_REQUIRED = 0x00000040;
}
"@

# Re-assert periodically so execution state stays pinned across lock/unlock & S0 transitions.
while ($true) {
    $null = [PowerKeepAwake]::SetThreadExecutionState(
        [PowerKeepAwake]::ES_CONTINUOUS -bor
        [PowerKeepAwake]::ES_SYSTEM_REQUIRED -bor
        [PowerKeepAwake]::ES_AWAYMODE_REQUIRED
    )
    Start-Sleep -Seconds 60
}

