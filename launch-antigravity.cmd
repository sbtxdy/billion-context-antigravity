@echo off
setlocal
chcp 65001 >nul
where pwsh >nul 2>&1
if %errorlevel%==0 (
  pwsh -NoProfile -ExecutionPolicy Bypass -File "%~dp0launch-antigravity.ps1" %*
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0launch-antigravity.ps1" %*
)
set "EXIT_CODE=%errorlevel%"
if %EXIT_CODE% neq 0 (
  setlocal EnableDelayedExpansion
  set "CMDLINE=!cmdcmdline:"=!"
  if /i not "!CMDLINE:/c=!"=="!CMDLINE!" pause
  endlocal
)
exit /b %EXIT_CODE%
