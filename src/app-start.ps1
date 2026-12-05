param([switch] $BuildOnly)
$ErrorActionPreference = 'Stop'
try {
    $systemModules = Join-Path $PSHOME 'Modules'
    $env:PSModulePath = $systemModules + ';' + $env:PSModulePath
    Import-Module (Join-Path $systemModules 'Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1')
    $project = Split-Path -Parent $PSScriptRoot
    $source = Join-Path $PSScriptRoot 'ArchiveWindow.cs'
    $icon = Join-Path $PSScriptRoot 'ui\archive-uploader.ico'
    [byte[]] $buildInputs = [IO.File]::ReadAllBytes($source) + [IO.File]::ReadAllBytes($icon)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hash = [BitConverter]::ToString($sha.ComputeHash($buildInputs)).Replace('-', '').Substring(0, 16) }
    finally { $sha.Dispose() }
    $directory = Join-Path $project ".cache\desktop\$hash"
    $executable = Join-Path $directory 'Archive-Uploader.exe'
    if (-not (Test-Path -LiteralPath $executable)) {
        $null = [IO.Directory]::CreateDirectory($directory)
        $temporary = Join-Path $directory "build-$PID.exe"
        try {
            $compiler = [CodeDom.Compiler.CompilerParameters]::new()
            $compiler.ReferencedAssemblies.AddRange([string[]] @(
                'System.dll', 'System.Core.dll', 'System.Windows.Forms.dll', ([psobject].Assembly.Location)))
            $compiler.GenerateExecutable = $true
            $compiler.OutputAssembly = $temporary
            $compiler.CompilerOptions = '/target:winexe /win32icon:"{0}"' -f $icon
            Add-Type -LiteralPath $source -CompilerParameters $compiler -WarningAction SilentlyContinue
            try { [IO.File]::Move($temporary, $executable) }
            catch [IO.IOException] { if (-not (Test-Path -LiteralPath $executable)) { throw } }
        } finally { if (Test-Path -LiteralPath $temporary) { [IO.File]::Delete($temporary) } }
    }
    if ($BuildOnly) { Write-Output $executable; return }
    Start-Process -FilePath $executable -WorkingDirectory $project
} catch {
    if ($BuildOnly) { throw }
    try {
        . (Join-Path $PSScriptRoot 'app-path.ps1')
        $logs = Get-ArchiveAppDirectory
        $null = [IO.Directory]::CreateDirectory($logs)
        [IO.File]::WriteAllText((Join-Path $logs 'startup-error.txt'), $_.Exception.Message)
    } catch { }
    Add-Type -AssemblyName System.Windows.Forms
    $null = [Windows.Forms.MessageBox]::Show('画面を起動できませんでした。アプリのフォルダーに書き込めるか確認してください。',
        'Archive-Uploader', 'OK', 'Error')
    exit 1
}
