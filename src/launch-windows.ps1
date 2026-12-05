$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$project = Split-Path -Parent $PSScriptRoot
$source = $env:ARCHIVE_UPLOADER_INPUT
$messages = [System.Collections.Generic.List[string]]::new()

try {
    if ($env:ARCHIVE_UPLOADER_EXTRA) { throw '動画は1本ずつ指定してください。' }
    if (-not $source) {
        Add-Type -AssemblyName System.Windows.Forms
        $dialog = [System.Windows.Forms.OpenFileDialog]::new()
        try {
            $dialog.Title = '無言カットする動画を選択'
            $dialog.Filter = '動画ファイル|*.mp4;*.mkv;*.mov;*.webm;*.avi;*.m4v;*.ts;*.m2ts|すべてのファイル|*.*'
            if ($dialog.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) { return }
            $source = $dialog.FileName
        } finally {
            $dialog.Dispose()
        }
    }

    # Explorer may still have the PATH from before Node.js or FFmpeg was installed.
    $env:Path += ';' + [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' +
        [Environment]::GetEnvironmentVariable('Path', 'User')
    $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $node) { throw 'Node.js が見つかりません。インストールと PATH を確認してください。' }
    Write-Host '無言カットを開始します。完了すると比較レポートを開きます。'

    # Windows PowerShell treats redirected native stderr as error records. Keep
    # them readable and check Node's exit code after both streams are consumed.
    $ErrorActionPreference = 'Continue'
    & $node.Source (Join-Path $project 'silence-cut.mjs') --open-report -- $source 2>&1 | ForEach-Object {
        $line = $_.ToString()
        $messages.Add($line)
        Write-Host $line
    }
    if ($LASTEXITCODE -ne 0) { throw "無言カットに失敗しました (終了コード $LASTEXITCODE)。" }
} catch {
    $detail = $_.Exception.Message
    $messages.Add($detail)
    Write-Host $detail
    try {
        $output = Join-Path $project 'silence-cut-output'
        New-Item -ItemType Directory -Force -Path $output -ErrorAction Stop | Out-Null
        $log = Join-Path $output "launch-error-$(Get-Date -Format 'yyyyMMdd-HHmmss-fff')-$PID.log"
        $messages | Set-Content -LiteralPath $log -Encoding UTF8 -ErrorAction Stop
        Write-Host "エラーログ  $log"
    } catch {
        Write-Host "ログを書き込めませんでした。$($_.Exception.Message)"
    }
    exit 1
}
