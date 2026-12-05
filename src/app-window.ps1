param([string] $DataDirectory)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$sdk = Join-Path $PSScriptRoot 'webview2'
Add-Type -LiteralPath (Join-Path $sdk 'Microsoft.Web.WebView2.Core.dll')
Add-Type -LiteralPath (Join-Path $sdk 'Microsoft.Web.WebView2.WinForms.dll')
. (Join-Path $PSScriptRoot 'app-path.ps1')
. (Join-Path $PSScriptRoot 'app-progress.ps1')
Update-ArchiveAppPath
$storage = Get-ArchiveAppDirectory $DataDirectory
$null = [IO.Directory]::CreateDirectory($storage)
$shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$utf8 = [Text.UTF8Encoding]::new($false)
$uiPath = Join-Path $PSScriptRoot 'ui'
$page = 'https://archive-uploader.local/index.html'
$script:operation = $null
$script:poll = $null
$script:snapshot = $null
$script:initialEnvironment = $false
$script:bootstrap = $false
$script:scheduleRefreshed = $false
$script:signature = ''
$script:nextCleanup = [DateTime]::UtcNow.AddSeconds(10)
$script:nextBusyPoll = [DateTime]::MinValue
$script:revision = 0
$script:ready = $false
$script:pickerOpen = $false
$stateFiles = @('settings.json', 'state.json', 'twitch.json', 'youtube.json', 'youtube-pending.json')

[Windows.Forms.Application]::EnableVisualStyles()
$form = [Windows.Forms.Form]::new()
$form.Text = 'Archive Uploader'
$form.StartPosition = 'CenterScreen'
$form.AutoScaleMode = 'Dpi'
$form.ClientSize = [Drawing.Size]::new(1030, 603)
$form.MinimumSize = [Drawing.Size]::new(790, 530)
$form.BackColor = [Drawing.Color]::FromArgb(248, 252, 255)
$view = [Microsoft.Web.WebView2.WinForms.WebView2]::new()
$view.Dock = 'Fill'
$view.DefaultBackgroundColor = $form.BackColor
$view.CreationProperties = [Microsoft.Web.WebView2.WinForms.CoreWebView2CreationProperties]::new()
$view.CreationProperties.UserDataFolder = Join-Path $storage 'webview'
$form.Controls.Add($view)

function Send-View([string] $type, $data) {
    if ($script:ready) {
        $json = @{ type = $type; data = $data } | ConvertTo-Json -Depth 24 -Compress
        $view.CoreWebView2.PostWebMessageAsJson($json)
    }
}

function Get-ApprovedArtwork {
    # Read the original local artwork as data. The approved preview script is never executed here.
    $preview = Join-Path (Split-Path -Parent $PSScriptRoot) 'design-preview\archive-uploader-kawaii-v2.html'
    if (-not [IO.File]::Exists($preview)) { return }
    $html = [IO.File]::ReadAllText($preview, $utf8)
    $cat = [regex]::Match($html, '(?s)<picture class="au2-tab-cat".*?srcset="(data:image/png;base64,[A-Za-z0-9+/=]+)".*?src="(data:image/gif;base64,[A-Za-z0-9+/=]+)"')
    $packed = [regex]::Match($html, '(?s)const runnerFrames = \{(.*?)\r?\n  \};').Groups[1].Value
    $frames = @{}
    foreach ($pose in @('idle', 'running', 'stopping', 'cheering')) {
        $data = [regex]::Match($packed, "(?s)\b${pose}:\s*\[(.*?)\]").Groups[1].Value
        $frames[$pose] = @([regex]::Matches($data, "'([A-Za-z0-9+/=]+)'") | ForEach-Object { $_.Groups[1].Value })
    }
    @{
        cat = $cat.Groups[2].Value; stillCat = $cat.Groups[1].Value
        runner = if ($frames.idle.Count -ge 2 -and $frames.running.Count -ge 9 -and
            $frames.stopping.Count -ge 2 -and $frames.cheering.Count -ge 13) { $frames }
    }
}

function Start-ProcessReader($start, $payload, [string] $action) {
    $start.UseShellExecute = $false; $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true; $start.RedirectStandardOutput = $true; $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = $utf8; $start.StandardErrorEncoding = $utf8
    $process = [Diagnostics.Process]::Start($start)
    try {
        $read = @{ process = $process; action = $action; output = $process.StandardOutput.ReadToEndAsync(); errors = $process.StandardError.ReadToEndAsync() }
        if ($null -ne $payload) {
            $bytes = $utf8.GetBytes(($payload | ConvertTo-Json -Depth 8 -Compress))
            $process.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
        }
        $process.StandardInput.Close()
        $read
    } catch { $process.Dispose(); throw }
}

function Launch-Engine([string] $action, $payload) {
    $start = [Diagnostics.ProcessStartInfo]::new($shell)
    $start.Arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -Action {1}' -f (Join-Path $PSScriptRoot 'app-command.ps1'), $action
    $start.EnvironmentVariables['ARCHIVE_UPLOADER_DATA'] = $storage
    Start-ProcessReader $start $payload $action
}

function Read-Response($handle) {
    if (-not $handle.process.HasExited -or -not $handle.output.IsCompleted -or -not $handle.errors.IsCompleted) { return }
    try {
        if ($handle.action -eq 'install-node') {
            return @{ ok = ($handle.process.ExitCode -eq 0); code = 'node-install' }
        }
        $value = $handle.output.GetAwaiter().GetResult()
        if ($value.Trim()) { return ($value | ConvertFrom-Json) }
        @{ ok = $false; code = 'launcher' }
    } catch { @{ ok = $false; code = 'launcher' } }
    finally {
        $handle.process.Dispose()
        if ($handle.cancelPath) { try { [IO.File]::Delete($handle.cancelPath) } catch { } }
    }
}

function Send-Result([string] $action, $response, [bool] $quiet = $false) {
    $data = $response.data
    if ($response.ok -and $data.settings) {
        $script:snapshot = $data
        $script:revision++
        Send-View 'snapshot' @{ action = $action; snapshot = $data }
    }
    if ($response.ok -and $data.node) { Send-View 'environment' $data }
    $reason = if ($response.error) { $response.error } else {
        switch ($response.code) {
            'node' { 'Node.jsが見つかりません。「動作環境」から導入してください。' }
            'busy' { '別の処理が実行中です。完了後にもう一度お試しください。' }
            'node-install' { 'WinGetでNode.jsを導入できませんでした。Windowsの「アプリ インストーラー」とネット接続を確認してください。' }
            default { '処理を起動できませんでした。保存先へのアクセスと動作環境を確認してください。' }
        }
    }
    Send-View 'result' @{ action = $action; ok = [bool]$response.ok; quiet = $quiet;
        error = if (-not $response.ok) { $reason }; oauthCancelled = [bool]$data.oauthCancelled }
}

function Start-Operation([string] $action, $payload, [switch] $Quiet, $VerifyInstallation) {
    if ($script:operation) { return }
    try {
        $cancelPath = $null
        if ($action -eq 'connect-youtube') {
            $attempt = [Guid]::NewGuid().ToString('N')
            $payload = @{ path = $payload.path; attempt = $attempt }
            $cancelPath = Join-Path $storage "oauth-cancel-$attempt.signal"
        }
        if ($action -eq 'install-node') {
            $winget = Get-Command winget.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
            if (-not $winget) { Send-Result $action @{ ok = $false; code = 'node-install' }; return }
            $start = [Diagnostics.ProcessStartInfo]::new($winget.Source)
            $start.Arguments = 'install --exact --id OpenJS.NodeJS.LTS --source winget --accept-source-agreements --accept-package-agreements --disable-interactivity'
            $script:operation = Start-ProcessReader $start $null $action
        } else { $script:operation = Launch-Engine $action $payload }
        $script:operation.cancelPath = $cancelPath
        $script:operation.quiet = [bool]$Quiet
        $script:operation.installOptions = if ($action -in @('install-node', 'install-tools')) { $payload }
        $script:operation.verifyInstallation = $VerifyInstallation
        if ($VerifyInstallation) { Send-View 'install-verifying' }
        else { Send-View 'started' @{ action = $action; quiet = [bool]$Quiet; sourceId = $payload.sourceId } }
    } catch {
        if ($VerifyInstallation) { Send-Result 'install-tools' @{ ok = $false; code = 'launcher' } }
        else { Send-Result $action @{ ok = $false; code = 'launcher' } ([bool]$Quiet) }
    }
}

function Stop-YouTubeAuthorization {
    if (-not $script:operation.cancelPath -or $script:operation.cancelRequested) { return }
    try {
        [IO.File]::WriteAllText($script:operation.cancelPath, '')
        $script:operation.cancelRequested = $true
        Send-View 'oauth-cancelling'
    } catch { Send-View 'notice' @{ text = '承認待ちを取り消せませんでした。もう一度お試しください。'; failed = $true } }
}

function Refresh-Snapshot {
    if ($script:poll -or $script:bootstrap) { return }
    try {
        $script:poll = Launch-Engine 'status' $null
        $script:poll.revision = $script:revision
        $script:nextBusyPoll = [DateTime]::UtcNow.AddSeconds(1)
    } catch { Send-View 'notice' @{ text = '設定を読み込めませんでした。'; failed = $true } }
}

function Open-Local([string] $path) {
    try {
        if (-not $path -or -not (Test-Path -LiteralPath $path)) { throw 'Missing path' }
        Invoke-Item -LiteralPath $path
    } catch { Send-View 'notice' @{ text = '保存先のファイルを開けませんでした。'; failed = $true } }
}

function Open-Web([string] $url) {
    try { Start-Process -FilePath $url -ErrorAction Stop }
    catch { Send-View 'notice' @{ text = '既定のブラウザーを開けませんでした。'; failed = $true } }
}

function Choose-File([bool] $oauth) {
    if ($script:pickerOpen -or $script:operation) { return }
    $script:pickerOpen = $true
    $dialog = [Windows.Forms.OpenFileDialog]::new()
    try {
        if ($oauth) {
            $dialog.Title = 'GoogleのOAuthクライアントJSONを選ぶ'
            $dialog.Filter = 'OAuthクライアント（JSON）|*.json'
        } else {
            $dialog.Title = '試し切りする動画を選ぶ'
            $dialog.Filter = '動画ファイル|*.mp4;*.mkv;*.mov;*.webm;*.avi;*.m4v;*.ts;*.m2ts|すべてのファイル|*.*'
        }
        if ($dialog.ShowDialog($form) -ne 'OK') { return }
        if ($oauth) { Start-Operation 'connect-youtube' @{ path = $dialog.FileName } }
        else { Send-View 'file' @{ path = $dialog.FileName; name = $dialog.SafeFileName } }
    } catch { Send-View 'notice' @{ text = 'ファイル選択を開けませんでした。'; failed = $true } }
    finally { $dialog.Dispose(); $script:pickerOpen = $false }
}

function Choose-TrialDirectory {
    if ($script:pickerOpen -or $script:operation -or -not $script:snapshot) { return }
    $script:pickerOpen = $true
    $dialog = [Windows.Forms.FolderBrowserDialog]::new()
    try {
        $dialog.Description = '試し切りの保存先を選ぶ'
        $current = [string]$script:snapshot.trialDirectory
        $dialog.SelectedPath = if ([IO.Directory]::Exists($current)) { $current } else { $storage }
        if ($dialog.ShowDialog($form) -eq 'OK' -and $dialog.SelectedPath -cne $current) {
            Start-Operation 'set-trial-directory' @{ path = $dialog.SelectedPath }
        }
    } catch { Send-View 'notice' @{ text = '保存先のフォルダーを選べませんでした。'; failed = $true } }
    finally { $dialog.Dispose(); $script:pickerOpen = $false }
}

function Open-TrialDirectory {
    try {
        $path = [string]$script:snapshot.trialDirectory
        if (-not $path) { return }
        $null = [IO.Directory]::CreateDirectory($path)
        Invoke-Item -LiteralPath $path
    } catch { Send-View 'notice' @{ text = '試し切りの保存先を開けませんでした。'; failed = $true } }
}

function Open-Result($inputData) {
    $state = $script:snapshot.state
    $item = switch ($inputData.source) {
        'trial' { @{ edit = $state.trial } }
        'post' { $state.urlJob }
        'auto' {
            $source = if ($inputData.sourceId -and $state.sourceStates) {
                $state.sourceStates.PSObject.Properties[[string]$inputData.sourceId].Value
            }
            $rows = if ($source.preview) { $source.preview.videos } else { $state.jobs }
            $rows | Where-Object { $_.id -ceq $inputData.id } | Select-Object -First 1
        }
    }
    if (-not $item) { return }
    switch ($inputData.kind) {
        'report' { Open-Local $item.edit.report }
        'vod' {
            if ($item.source.platform -eq 'youtube' -and $item.source.id -cmatch '^[\w-]{11}$') {
                Open-Web "https://www.youtube.com/watch?v=$($item.source.id)"
            } elseif ($item.id -match '^\d+$') { Open-Web "https://www.twitch.tv/videos/$($item.id)" }
        }
        'video' { if ($item.videoId -cmatch '^[\w-]{11}$') { Open-Web "https://www.youtube.com/watch?v=$($item.videoId)" } }
    }
}

$timer = [Windows.Forms.Timer]::new()
$timer.Interval = 250
$timer.Add_Tick({
    if ($script:operation) {
        $response = Read-Response $script:operation
        if ($response) {
            $complete = $script:operation
            $script:operation = $null
            if ($response.ok -and $complete.action -eq 'install-node') {
                $script:bootstrap = $false
                $script:initialEnvironment = $true
                Send-View 'node-ready'
                Refresh-Snapshot
                Start-Operation 'install-tools' $complete.installOptions
            } elseif ($complete.action -eq 'install-tools') {
                # Refresh versions and PATH in a fresh worker, even after a partial installation.
                $script:initialEnvironment = $true
                Start-Operation 'environment' $null -VerifyInstallation @{ result = $response; options = $complete.installOptions }
            } elseif ($complete.verifyInstallation) {
                $result = $complete.verifyInstallation.result
                if ($response.ok) { Send-View 'environment' $response.data }
                if ($result.ok) {
                    $result = $response
                    if ($response.ok -and ((@($response.data.tools | Where-Object { -not $_.ready })).Count -or
                        ($complete.verifyInstallation.options.silero -and -not $response.data.silero))) {
                        $result = @{ ok = $false; error = '導入したツールの一部を確認できません。再確認し、未導入のツールを確認してください。' }
                    }
                }
                Send-Result 'install-tools' $result
            } else {
                Send-Result $complete.action $response $complete.quiet
                if (-not $response.ok) { Refresh-Snapshot }
            }
        }
    }
    if ($script:poll) {
        $response = Read-Response $script:poll
        if ($response) {
            $readRevision = $script:poll.revision
            $script:poll = $null
            if ($readRevision -eq $script:revision) {
                if ($response.ok) {
                    $script:snapshot = $response.data
                    Send-View 'snapshot' @{ action = 'status'; snapshot = $script:snapshot }
                    if (-not $script:initialEnvironment -and -not $script:operation) {
                        $script:initialEnvironment = $true
                        Start-Operation 'environment' $null -Quiet
                    }
                } elseif ($response.code -eq 'node') {
                    $script:bootstrap = $true
                    Send-View 'bootstrap'
                } else { Send-Result 'status' $response }
            }
        }
    }
    $signature = ($stateFiles | ForEach-Object { [IO.File]::GetLastWriteTimeUtc((Join-Path $storage $_)).Ticks }) -join '-'
    $externalWork = $script:snapshot.busy -and -not $script:operation -and [DateTime]::UtcNow -ge $script:nextBusyPoll
    if (-not $script:poll -and ($signature -ne $script:signature -or $externalWork)) {
        $script:signature = $signature
        Refresh-Snapshot
    }
    if ($script:snapshot -and $script:initialEnvironment -and -not ($script:pickerOpen -or $script:poll -or $script:operation -or $script:snapshot.busy)) {
        if (-not $script:scheduleRefreshed -and ($script:snapshot.settings.sources | Where-Object auto)) {
            $script:scheduleRefreshed = $true
            Start-Operation 'refresh-schedule' $null -Quiet
        } elseif ($script:snapshot.cleanupPending -and [DateTime]::UtcNow -ge $script:nextCleanup) {
            $script:nextCleanup = [DateTime]::UtcNow.AddMinutes(1)
            Start-Operation 'cleanup-posted' $null -Quiet
        }
    }
})

$view.Add_CoreWebView2InitializationCompleted({
    param($sender, $eventArgs)
    if (-not $eventArgs.IsSuccess) {
        $script:initializationError = $eventArgs.InitializationException
        $form.Close()
        return
    }
    $core = $sender.CoreWebView2
    $core.Settings.AreDevToolsEnabled = $false
    $core.Settings.AreDefaultContextMenusEnabled = $false
    $core.Settings.AreBrowserAcceleratorKeysEnabled = $false
    $core.Settings.IsStatusBarEnabled = $false
    $core.Settings.IsPasswordAutosaveEnabled = $false
    $core.Settings.IsGeneralAutofillEnabled = $false
    $core.SetVirtualHostNameToFolderMapping('archive-uploader.local', $uiPath, 'Deny')
    $core.Add_NavigationStarting({ param($sender, $eventArgs) $eventArgs.Cancel = $eventArgs.Uri -cne $page })
    $core.Add_NewWindowRequested({ param($sender, $eventArgs) $eventArgs.Handled = $true })
    $core.Add_WebMessageReceived({
        param($sender, $eventArgs)
        if ($eventArgs.Source -cne $page) { return }
        try {
            $message = $eventArgs.WebMessageAsJson | ConvertFrom-Json
            $payload = $message.payload
            switch ($message.action) {
                'ready' {
                    if ($script:ready) { return }
                    $script:ready = $true
                    Send-View 'artwork' (Get-ApprovedArtwork)
                    Send-View 'progress-labels' @{ stages = $stageStatus; phases = $phaseStatus }
                    $timer.Start()
                    Refresh-Snapshot
                }
                # Modal UI must run after the WebView2 callback returns.
                'choose-video' { $null = $form.BeginInvoke([Action]{ Choose-File $false }) }
                'choose-oauth' { $null = $form.BeginInvoke([Action]{ Choose-File $true }) }
                'change-trial-directory' { $null = $form.BeginInvoke([Action]{ Choose-TrialDirectory }) }
                'open-trial-directory' { Open-TrialDirectory }
                'cancel-oauth' { Stop-YouTubeAuthorization }
                'open-result' { Open-Result $payload }
                'open-folder' { Open-Local $storage }
                'twitch-console' { Open-Web 'https://dev.twitch.tv/console/apps' }
                'google-console' { Open-Web 'https://console.cloud.google.com/apis/library/youtube.googleapis.com' }
                'install-tools' {
                    if ($script:bootstrap) { Start-Operation 'install-node' $payload }
                    else { Start-Operation 'install-tools' $payload }
                }
                'environment' { if (-not $script:bootstrap) { Start-Operation 'environment' $null } }
                { $_ -in @('save-source', 'delete-source', 'save-edit', 'save-twitch', 'set-auto', 'check', 'approve-preview', 'trial',
                    'post-archive-url', 'connect-youtube', 'confirm-youtube', 'disconnect-youtube') } {
                    if (-not $script:bootstrap) { Start-Operation $message.action $payload }
                }
            }
        } catch { Send-View 'notice' @{ text = '操作を開始できませんでした。'; failed = $true } }
    })
    $core.Navigate($page)
})

$form.Add_Shown({
    try { $null = $view.EnsureCoreWebView2Async() }
    catch { $script:initializationError = $_.Exception; $form.Close() }
})
$form.Add_FormClosing({ Stop-YouTubeAuthorization; $script:ready = $false })
try { [Windows.Forms.Application]::Run($form) }
finally { $timer.Dispose(); $form.Dispose() }
if ($script:initializationError) { throw $script:initializationError }
