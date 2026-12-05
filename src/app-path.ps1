function Update-ArchiveAppPath {
    $env:Path += ';' + [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' +
        [Environment]::GetEnvironmentVariable('Path', 'User')
}

function Get-ArchiveAppDirectory([string] $Directory) {
    if (-not $Directory) { $Directory = $env:ARCHIVE_UPLOADER_DATA }
    if (-not $Directory) { $Directory = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Archive-Uploader' }
    [IO.Path]::GetFullPath($Directory).TrimEnd('\')
}
