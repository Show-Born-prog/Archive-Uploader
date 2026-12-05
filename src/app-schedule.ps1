param(
    [Parameter(Mandatory)][ValidateSet('Enable', 'Refresh', 'Disable', 'Inspect', 'Run', 'Remove')][string] $Mode,
    [ValidatePattern('^(?:[01]\d|2[0-3]):[0-5]\d(?:,(?:[01]\d|2[0-3]):[0-5]\d)*$')][string] $At = '20:00',
    [string] $DataDirectory
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'app-path.ps1')
$directory = Get-ArchiveAppDirectory $DataDirectory
$sha = [Security.Cryptography.SHA256]::Create()
try { $hash = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($directory.ToUpperInvariant()))).Replace('-', '').Substring(0, 12) }
finally { $sha.Dispose() }
$userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$name = "Archive-Uploader-$userSid-$hash"

try {
    if ($Mode -in @('Enable', 'Refresh')) {
        $executable = & (Join-Path $PSScriptRoot 'app-start.ps1') -BuildOnly
        $argument = '--scheduled "{0}"' -f $directory
        $action = New-ScheduledTaskAction -Execute $executable -Argument $argument -WorkingDirectory (Split-Path -Parent $PSScriptRoot)
        $times = @($At.Split(',') | Sort-Object -Unique)
        if ($Mode -eq 'Refresh') {
            $existing = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
            if ($existing -and $existing.State -ne 'Disabled' -and $existing.Settings.MultipleInstances -eq 'Queue' -and
                $existing.Actions.Count -eq 1 -and $existing.Actions[0].Execute -eq $executable -and $existing.Actions[0].Arguments -eq $argument) {
                $dailyTimes = foreach ($trigger in $existing.Triggers) {
                    if ($trigger.CimClass.CimClassName -eq 'MSFT_TaskDailyTrigger' -and $trigger.Enabled -and $trigger.DaysInterval -eq 1 -and
                        $trigger.StartBoundary -match '^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2}):00$') {
                        $Matches[1]
                    }
                }
                $logon = @($existing.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' -and $_.Enabled })
                if ($existing.Triggers.Count -eq ($times.Count + 1) -and $logon.Count -eq 1 -and
                    (($dailyTimes | Sort-Object) -join ',') -eq ($times -join ',')) { return }
            }
        }
        $daily = @(foreach ($time in $times) {
            $when = [datetime]::Today.Add([timespan]::ParseExact($time, 'hh\:mm', [Globalization.CultureInfo]::InvariantCulture))
            $trigger = New-ScheduledTaskTrigger -Daily -At $when
            # An offset-free boundary follows the same local clock as the app's due-time check.
            $trigger.StartBoundary = $when.ToString('s', [Globalization.CultureInfo]::InvariantCulture)
            $trigger
        })
        $logon = New-ScheduledTaskTrigger -AtLogOn -User $userSid
        $principal = New-ScheduledTaskPrincipal -UserId $userSid -LogonType Interactive -RunLevel Limited
        $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
            -MultipleInstances Queue -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 5)
        $null = Register-ScheduledTask -TaskName $name -Action $action -Trigger ($daily + @($logon)) -Principal $principal `
            -Settings $settings -Description 'Daily Twitch archive processing for Archive-Uploader.' -Force
        $task = Get-ScheduledTask -TaskName $name
        if ($task.State -eq 'Disabled') { $null = Enable-ScheduledTask -InputObject $task }
    } elseif ($Mode -eq 'Disable') {
        $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
        if ($task -and $task.State -ne 'Disabled') { $null = Disable-ScheduledTask -InputObject $task }
    } elseif ($Mode -eq 'Run') {
        Start-ScheduledTask -TaskName $name
    } elseif ($Mode -eq 'Remove') {
        Unregister-ScheduledTask -TaskName $name -Confirm:$false
    } else {
        $task = Get-ScheduledTask -TaskName $name
        $info = Get-ScheduledTaskInfo -InputObject $task
        [ordered]@{ name = $name; state = [string]$task.State; startWhenAvailable = $task.Settings.StartWhenAvailable;
            triggers = @($task.Triggers | ForEach-Object { $_.CimClass.CimClassName }); startBoundary = $task.Triggers[0].StartBoundary;
            logonType = [string]$task.Principal.LogonType; execute = $task.Actions[0].Execute; lastResult = $info.LastTaskResult; lastRun = $info.LastRunTime.ToString('o');
            nextRun = $info.NextRunTime.ToString('o') } | ConvertTo-Json -Compress
    }
} catch {
    $code = $_.Exception.HResult -band 0xffff
    if ($code -eq 5) { Write-Output 'SCHEDULER_ACCESS_DENIED' }
    elseif ($code -eq 1722) { Write-Output 'SCHEDULER_UNAVAILABLE' }
    else { Write-Output ('SCHEDULER_ERROR_0X{0:X8}' -f $_.Exception.HResult) }
    exit 1
}
