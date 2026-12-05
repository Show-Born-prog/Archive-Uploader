param([Parameter(Mandatory)][string] $Action, [string] $DataDirectory)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'app-path.ps1')

# The launcher keeps the operating-system lock until Node exits. Windows releases
# the file handle after a shutdown or an interrupted task.
$lock = $null
try {
    Update-ArchiveAppPath
    $env:ARCHIVE_UPLOADER_DATA = Get-ArchiveAppDirectory $DataDirectory
    $env:ARCHIVE_UPLOADER_ACTIVE = '0'
    $null = [IO.Directory]::CreateDirectory($env:ARCHIVE_UPLOADER_DATA)
    $lockPath = Join-Path $env:ARCHIVE_UPLOADER_DATA 'worker.lock'
    try {
        $lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None')
    } catch [IO.IOException] {
        if (($_.Exception.HResult -band 0xffff) -notin @(32, 33)) { throw }
        if ($Action -notin @('status', 'environment')) { [Console]::WriteLine('{"ok":false,"code":"busy"}'); exit 1 }
        $env:ARCHIVE_UPLOADER_ACTIVE = '1'
    }
    if ($lock -and $Action -in @('status', 'environment')) {
        $lock.Dispose()
        $lock = $null
    }
    $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $node) { [Console]::WriteLine('{"ok":false,"code":"node"}'); exit 1 }
    if ($Action -notmatch '^[a-z-]+$') { throw 'Invalid action' }
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $node.Source
    $start.Arguments = '"{0}" {1}' -f (Join-Path $PSScriptRoot 'app-main.mjs'), $Action
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($start)
    try {
        $output = $process.StandardOutput.BaseStream.CopyToAsync([Console]::OpenStandardOutput())
        $errors = $process.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        if ($Action -notin @('status', 'scheduled')) {
            [Console]::OpenStandardInput().CopyTo($process.StandardInput.BaseStream)
        }
        $process.StandardInput.Close()
        $process.WaitForExit()
        $null = $output.GetAwaiter().GetResult()
        $null = $errors.GetAwaiter().GetResult()
        exit $process.ExitCode
    } finally { $process.Dispose() }
} catch {
    [Console]::WriteLine('{"ok":false,"code":"launcher"}')
    exit 1
} finally {
    if ($lock) { $lock.Dispose() }
}
