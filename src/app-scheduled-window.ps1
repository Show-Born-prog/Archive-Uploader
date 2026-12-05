param([Parameter(Mandatory)][string] $DataDirectory, [Parameter(Mandatory)][string] $Executable)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
. (Join-Path $PSScriptRoot 'app-progress.ps1')

$icon = [Windows.Forms.NotifyIcon]::new()
$trayIcon = [Drawing.Icon]::new((Join-Path $PSScriptRoot 'ui\archive-uploader.ico'))
$icon.Icon = $trayIcon
$icon.Text = 'Archive-Uploader · 定期実行を開始中'
$icon.Visible = $true
$exitCode = 1
$clock = [Diagnostics.Stopwatch]::StartNew()
$process = $null
function Open-ArchiveWindow {
    $startApp = [Diagnostics.ProcessStartInfo]::new($Executable)
    $startApp.UseShellExecute = $false
    $startApp.EnvironmentVariables['ARCHIVE_UPLOADER_DATA'] = $DataDirectory
    $opened = [Diagnostics.Process]::Start($startApp)
    $opened.Dispose()
}
$icon.Add_Click({ try { Open-ArchiveWindow } catch { } })
$icon.Add_BalloonTipClicked({ try { Open-ArchiveWindow } catch { } })
$timer = [Windows.Forms.Timer]::new()
$timer.Interval = 1000
$script:resultAt = $null
$script:runExitCode = 1
$script:notified = $false

try {
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $start.Arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -Action scheduled -DataDirectory "{1}"' -f `
        (Join-Path $PSScriptRoot 'app-command.ps1'), $DataDirectory
    $start.UseShellExecute = $false; $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true; $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = [Text.Encoding]::UTF8
    $process = [Diagnostics.Process]::Start($start)
    $output = $process.StandardOutput.ReadToEndAsync()
    $errors = $process.StandardError.ReadToEndAsync()
    $timer.Add_Tick({
        if ($null -ne $script:resultAt) {
            if ($clock.Elapsed.TotalSeconds -ge $script:resultAt + 6) { [Windows.Forms.Application]::ExitThread() }
            return
        }
        if ($process.HasExited -and $output.IsCompleted -and $errors.IsCompleted) {
            $script:runExitCode = $process.ExitCode
            $reply = try { $output.GetAwaiter().GetResult() | ConvertFrom-Json } catch { $null }
            if ($reply.data.skipped -or $reply.code -eq 'busy') { [Windows.Forms.Application]::ExitThread(); return }
            $caption = if ($reply.ok) { "定期実行が完了しました。新規投稿 $($reply.data.posted)件" }
                elseif ($reply.error) { $reply.error } else { '定期実行の結果を確認できませんでした。アプリで処理状況を確認してください。' }
            $icon.Text = if ($reply.ok) { 'Archive-Uploader · 定期実行完了' } else { 'Archive-Uploader · 定期実行エラー' }
            $icon.ShowBalloonTip(5000, 'Archive-Uploader', $caption, $(if ($reply.ok) { 'Info' } else { 'Error' }))
            $script:resultAt = $clock.Elapsed.TotalSeconds
            return
        }
        try {
            $state = [IO.File]::ReadAllText((Join-Path $DataDirectory 'state.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
            $run = $state.run
            if ($run.mode -eq 'scheduled' -and $run.stage -and -not $run.finishedAt) {
                $progress = if ($run.jobId) { $state.jobs.PSObject.Properties[[string]$run.jobId].Value.progress } else { $null }
                $channel = if ($run.channel) { "$($run.channel) · " } else { '' }
                $title = 'Archive-Uploader · ' + $channel + (Format-ProgressCaption $run.stage $progress)
                $icon.Text = $title.Substring(0, [Math]::Min(63, $title.Length))
                if (-not $script:notified) {
                    $script:notified = $true
                    $icon.ShowBalloonTip(3000, 'Archive-Uploader', '定期実行を開始しました。アイコンをクリックすると処理状況を開けます。', 'Info')
                }
            }
        } catch { }
    })
    $timer.Start()
    [Windows.Forms.Application]::Run()
    $exitCode = $script:runExitCode
} finally {
    $timer.Dispose()
    if ($process) { $process.Dispose() }
    $icon.Visible = $false
    $icon.Dispose()
    $trayIcon.Dispose()
}
$exitCode
