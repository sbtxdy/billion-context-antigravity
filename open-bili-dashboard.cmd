@echo off
setlocal
set "CFG=%~dp0bili-antigravity.json"
set "URL=http://127.0.0.1:8787/__bili/"
set "PS_EXE=powershell"
where pwsh >nul 2>nul && set "PS_EXE=pwsh"
if not exist "%CFG%" goto :open
for /f "usebackq delims=" %%U in (`%PS_EXE% -NoProfile -NonInteractive -Command "$u='http://127.0.0.1:8787/__bili/';try{$q=[string][char]34;$raw=[IO.File]::ReadAllText($env:CFG,[Text.Encoding]::UTF8).TrimStart([char]0xFEFF);$noComments=[regex]::Replace($raw,$q+'(?:\\.|[^'+$q+'\\])*'+$q+'|//[^\r\n]*|/\*[\s\S]*?\*/',{param($m)if($m.Value.StartsWith($q)){$m.Value}else{''}});$clean=[regex]::Replace($noComments,$q+'(?:\\.|[^'+$q+'\\])*'+$q+'|,(?=\s*[\]}])',{param($m)if($m.Value.StartsWith($q)){$m.Value}else{''}});$c=ConvertFrom-Json $clean;$rh=if($null -ne $c -and $c.PSObject.Properties['host'] -and $null -ne $c.host){([string]$c.host).Trim().ToLowerInvariant()}else{''};$h=if($rh -in @('127.0.0.1','localhost')){$rh}elseif($rh -eq '::1'){'[::1]'}else{'127.0.0.1'};$p=8787;if($null -ne $c -and $c.PSObject.Properties['port'] -and $null -ne $c.port -and [int]::TryParse(([string]$c.port).Trim(),[Globalization.NumberStyles]::None,[Globalization.CultureInfo]::InvariantCulture,[ref]$p) -and $p -ge 1 -and $p -le 65535){}else{$p=8787};$u='http://'+$h+':'+$p+'/__bili/'}catch{};$u"`) do set "URL=%%U"
:open
if defined BILI_DASHBOARD_DRY_RUN (
  echo %URL%
  exit /b 0
)
start "" "%URL%"
