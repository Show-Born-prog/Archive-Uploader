param([ValidateSet('protect', 'unprotect')][string] $Mode)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$content = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
$entropy = [Text.Encoding]::ASCII.GetBytes('Archive-Uploader')
if ($Mode -eq 'protect') {
    $result = [Security.Cryptography.ProtectedData]::Protect($content, $entropy, $scope)
} else {
    $result = [Security.Cryptography.ProtectedData]::Unprotect($content, $entropy, $scope)
}
[Console]::Write([Convert]::ToBase64String($result))
