@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
if "%~1"=="" (
  echo Drag one video file onto this .cmd file.
  pause
  exit /b 1
)
if not "%~2"=="" (
  echo Choose one video file at a time.
  pause
  exit /b 1
)
node "%~dp0silence-cut.mjs" "%~f1"
if errorlevel 1 (
  pause
  exit /b 1
)
pause
