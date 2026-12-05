@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "ARCHIVE_UPLOADER_INPUT=%~f1"
set "ARCHIVE_UPLOADER_EXTRA=%~2"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0src\launch-windows.ps1"
set "launchExit=%ERRORLEVEL%"
if not "%launchExit%"=="0" pause
exit /b %launchExit%
