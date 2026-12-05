@echo off
setlocal EnableExtensions DisableDelayedExpansion
start "" "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File "%~dp0src\app-start.ps1"
