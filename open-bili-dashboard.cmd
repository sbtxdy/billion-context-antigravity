@echo off
setlocal
set "CFG=%~dp0bili-antigravity.json"
set "URL=http://127.0.0.1:8787/__bili/"
set "HAS_NODE=0"
where node >nul 2>nul && set "HAS_NODE=1"
set "PS_EXE=powershell"
where pwsh >nul 2>nul && set "PS_EXE=pwsh"
if not exist "%CFG%" goto parsed_done
if "%HAS_NODE%"=="0" goto parse_ps

for /f "usebackq delims=" %%U in (`node -e "var u='http://127.0.0.1:8787/__bili/';try{var s=require('fs').readFileSync(process.env.CFG,'utf8').replace(/^\uFEFF/,''),o='',i=0,q=0,e=0,n=s.length;while(i<n){var c=s[i],d=s[i+1];if(q){o+=c;if(e)e=0;else if(c==='\\')e=1;else if(c==='\x22')q=0;i++;continue;}if(c==='\x22'){q=1;o+=c;i++;continue;}if(c==='/'&&d==='/'){i+=2;while(i<n&&s[i]!=='\n')i++;continue;}if(c==='/'&&d==='*'){i+=2;while(i<n&&!(s[i]==='*'&&s[i+1]==='/'))i++;i+=2;continue;}o+=c;i++;}var z='',j=0;q=0;e=0;n=o.length;while(j<n){var c=o[j];if(q){z+=c;if(e)e=0;else if(c==='\\')e=1;else if(c==='\x22')q=0;j++;continue;}if(c==='\x22'){q=1;z+=c;j++;continue;}if(c===','){var k=j+1;while(k<n&&/\s/.test(o[k]))k++;if(o[k]==='}'||o[k]===']'){j++;continue;}}z+=c;j++;}var cfg=JSON.parse(z);if(cfg&&typeof cfg==='object'&&!Array.isArray(cfg)){var rh=cfg.host!=null?String(cfg.host).trim().toLowerCase():'';var h=(rh==='127.0.0.1'||rh==='localhost')?rh:(rh==='::1'?'[::1]':'127.0.0.1');var ps=cfg.port!=null?String(cfg.port).trim():'';var pn=/^\d+$/.test(ps)?Number(ps):0;var p=(Number.isInteger(pn)&&pn>=1&&pn<=65535)?pn:8787;u='http://'+h+':'+p+'/__bili/';}}catch(err){}console.log(u);"`) do set "URL=%%U"
goto parsed_done

:parse_ps
for /f "usebackq delims=" %%U in (`%PS_EXE% -NoProfile -NonInteractive -Command "$u='http://127.0.0.1:8787/__bili/';try{$q=[string][char]34;$raw=[IO.File]::ReadAllText($env:CFG,[Text.Encoding]::UTF8).TrimStart([char]0xFEFF);$noComments=[regex]::Replace($raw,$q+'(?:\\.|[^'+$q+'\\])*'+$q+'|//[^\r\n]*|/\*[\s\S]*?\*/',{param($m)if($m.Value.StartsWith($q)){$m.Value}else{''}});$clean=[regex]::Replace($noComments,$q+'(?:\\.|[^'+$q+'\\])*'+$q+'|,(?=\s*[\]}])',{param($m)if($m.Value.StartsWith($q)){$m.Value}else{''}});$c=ConvertFrom-Json $clean;$rh=if($null -ne $c -and $c.PSObject.Properties['host'] -and $null -ne $c.host){([string]$c.host).Trim().ToLowerInvariant()}else{''};$h=if($rh -in @('127.0.0.1','localhost')){$rh}elseif($rh -eq '::1'){'[::1]'}else{'127.0.0.1'};$p=8787;if($null -ne $c -and $c.PSObject.Properties['port'] -and $null -ne $c.port -and [int]::TryParse(([string]$c.port).Trim(),[Globalization.NumberStyles]::None,[Globalization.CultureInfo]::InvariantCulture,[ref]$p) -and $p -ge 1 -and $p -le 65535){}else{$p=8787};$u='http://'+$h+':'+$p+'/__bili/'}catch{};$u"`) do set "URL=%%U"

:parsed_done
if defined BILI_DASHBOARD_DRY_RUN echo %URL%
if defined BILI_DASHBOARD_DRY_RUN exit /b 0
chcp 65001 >nul
set "HEALTH_URL=%URL%health"
set "HEALTH_OK=0"
if "%HAS_NODE%"=="0" goto health_ps

node -e "var req=require('http').get(process.env.HEALTH_URL,{timeout:1500},function(res){res.resume();process.exit(res.statusCode===200?0:1);});req.on('timeout',function(){req.destroy();process.exit(1);});req.on('error',function(){process.exit(1);});" >nul 2>&1
if not errorlevel 1 set "HEALTH_OK=1"
goto health_done

:health_ps
%PS_EXE% -NoProfile -NonInteractive -Command "try{$p=@{Uri=$env:HEALTH_URL;UseBasicParsing=$true;TimeoutSec=2;ErrorAction='Stop'};if($PSVersionTable.PSVersion.Major -ge 6){$p.NoProxy=$true;$r=Invoke-WebRequest @p;if($r.StatusCode -eq 200){exit 0}else{exit 1}}else{$req=[System.Net.HttpWebRequest]::Create([uri]$env:HEALTH_URL);$req.Proxy=$null;$req.KeepAlive=$false;$req.Timeout=2000;$resp=$req.GetResponse();$code=[int]$resp.StatusCode;$resp.Dispose();if($code -eq 200){exit 0}else{exit 1}}}catch{exit 1}" >nul 2>&1
if not errorlevel 1 set "HEALTH_OK=1"

:health_done
set "NEED_START=0"
if "%HEALTH_OK%"=="0" if exist "%~dp0launch-antigravity.ps1" set "NEED_START=1"
set "START_EXIT=0"
if "%NEED_START%"=="0" goto open_browser
echo [INFO] Local proxy is not running; starting via launch-antigravity.ps1 -ProxyOnly...
%PS_EXE% -NoProfile -ExecutionPolicy Bypass -File "%~dp0launch-antigravity.ps1" -ProxyOnly
set "START_EXIT=%errorlevel%"
if %START_EXIT% equ 0 goto open_browser
echo [ERROR] Failed to auto-start proxy ^(ExitCode=%START_EXIT%^). Check bili.log and retry.
setlocal EnableDelayedExpansion
set "CMDLINE=!cmdcmdline:"=!"
if /i not "!CMDLINE:/c=!"=="!CMDLINE!" pause
endlocal
exit /b %START_EXIT%

:open_browser
if defined BILI_DASHBOARD_SKIP_OPEN exit /b 0
start "" "%URL%"
