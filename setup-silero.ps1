$ErrorActionPreference = 'Stop'
$modelUrl = 'https://raw.githubusercontent.com/snakers4/silero-vad/v6.2.1/src/silero_vad/data/silero_vad.onnx'
$modelHash = '1A153A22F4509E292A94E67D6F9B85E8DEB25B4988682B7E174C65279D8788E3'
Push-Location -LiteralPath $PSScriptRoot
try {
    npm.cmd install --no-save --no-package-lock --ignore-scripts --no-audit --no-fund onnxruntime-node@1.31.1
    if ($LASTEXITCODE -ne 0) { throw 'ONNX Runtime installation failed.' }
    New-Item -ItemType Directory -Force -Path .cache | Out-Null
    $modelPath = Join-Path $PSScriptRoot '.cache/silero_vad.onnx'
    if ((Test-Path -LiteralPath $modelPath) -and (Get-FileHash -LiteralPath $modelPath).Hash -eq $modelHash) {
        Write-Host 'Silero is ready.'
        return
    }
    $temporary = "$modelPath.$([guid]::NewGuid()).tmp"
    try {
        curl.exe --fail --location --silent --show-error --max-time 60 --output $temporary $modelUrl
        if ($LASTEXITCODE -ne 0) { throw 'Silero model download failed.' }
        if ((Get-FileHash -LiteralPath $temporary).Hash -ne $modelHash) { throw 'Unexpected Silero model checksum.' }
        Move-Item -LiteralPath $temporary -Destination $modelPath -Force
    } finally {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
    }
    Write-Host 'Silero is ready.'
} finally {
    Pop-Location
}
