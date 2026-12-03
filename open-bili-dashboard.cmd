@echo off
setlocal
set "CFG=%~dp0bili-antigravity.json"
set "URL=http://127.0.0.1:8787/__bili/"
set "PS_EXE=powershell"
where pwsh >nul 2>nul && set "PS_EXE=pwsh"
if not exist "%CFG%" goto :open
for /f "usebackq delims=" %%U in (`%PS_EXE% -NoProfile -NonInteractive -Command "$u='http://127.0.0.1:8787/__bili/';try{$q=[char]34;$raw=[IO.File]::ReadAllText($env:CFG,[Text.Encoding]::UTF8);$clean=[regex]::Replace($raw,$q+'(?:\\.|[^'+$q+'\\])*'+$q+'|//[^\r\n]*|/\*[\s\S]*?\*/',{param($m)if($m.Value.StartsWith($q)){$m.Value}else{''}});$c=ConvertFrom-Json $clean;$h=if($c.host -in @('127.0.0.1','localhost')){$c.host}elseif($c.host -eq '::1'){'[::1]'}else{'127.0.0.1'};$p=8787;if($null -ne $c.port -and [int]::TryParse([string]$c.port,[ref]$p) -and $p -ge 1 -and $p -le 65535){}else{$p=8787};$u='http://'+$h+':'+$p+'/__bili/'}catch{};$u"`) do set "URL=%%U"
:open
if defined BILI_DASHBOARD_DRY_RUN (
  echo %URL%
  exit /b 0
)
start "" "%URL%"
