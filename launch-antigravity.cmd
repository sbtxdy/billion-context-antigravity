@echo off
chcp 65001 >nul
where pwsh >nul 2>&1
if %errorlevel%==0 (
  pwsh -NoProfile -ExecutionPolicy Bypass -File "%~dp0launch-antigravity.ps1" %*
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0launch-antigravity.ps1" %*
)
if %errorlevel% neq 0 pause
