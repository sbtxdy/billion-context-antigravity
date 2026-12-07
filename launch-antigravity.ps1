param(
    [switch]$Restart,
    [switch]$ProxyOnly,
    [switch]$RestartProxy,
    [switch]$Gui,
    [int]$Port = 8787
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Show-GuiMessage {
    param(
        [string]$Message,
        [string]$Title = 'Antigravity (压缩代理)',
        [int]$Buttons = 0  # 0=OK+Info, 16=Error, 36=YesNo+Question
    )
    $ws = New-Object -ComObject WScript.Shell
    return $ws.Popup($Message, 0, $Title, $Buttons)
}

function Fail-Exit {
    param([string]$Message)
    Write-Host "[ERROR] $Message" -ForegroundColor Red
    if ($Gui) {
        $null = Show-GuiMessage -Message $Message -Buttons 16
    }
    exit 1
}

function Resolve-BiliConfigEndpoint {
    param(
        [string]$Path,
        [int]$DefaultPort = 8787
    )
    $bindHost = '127.0.0.1'
    $urlHost = '127.0.0.1'
    $resolvedPort = $DefaultPort
    if (-not $Path -or -not (Test-Path $Path)) {
        return [PSCustomObject]@{ Host = $bindHost; UrlHost = $urlHost; Port = $resolvedPort }
    }
    try {
        $q = [string][char]34
        $raw = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8).TrimStart([char]0xFEFF)
        $noComments = [regex]::Replace(
            $raw,
            $q + '(?:\\.|[^' + $q + '\\])*' + $q + '|//[^\r\n]*|/\*[\s\S]*?\*/',
            { param($m) if ($m.Value.StartsWith($q)) { $m.Value } else { '' } }
        )
        $clean = [regex]::Replace(
            $noComments,
            $q + '(?:\\.|[^' + $q + '\\])*' + $q + '|,(?=\s*[\]}])',
            { param($m) if ($m.Value.StartsWith($q)) { $m.Value } else { '' } }
        )
        $cfg = ConvertFrom-Json $clean
        if ($null -ne $cfg) {
            if ($cfg.PSObject.Properties['host'] -and $null -ne $cfg.host) {
                $h = ([string]$cfg.host).Trim().ToLowerInvariant()
                if ($h -in @('127.0.0.1', 'localhost')) {
                    $bindHost = $h
                    $urlHost = $h
                } elseif ($h -eq '::1') {
                    $bindHost = '::1'
                    $urlHost = '[::1]'
                }
            }
            if ($cfg.PSObject.Properties['port'] -and $null -ne $cfg.port) {
                $parsedPort = 0
                if ([int]::TryParse(
                        ([string]$cfg.port).Trim(),
                        [System.Globalization.NumberStyles]::None,
                        [System.Globalization.CultureInfo]::InvariantCulture,
                        [ref]$parsedPort
                    ) -and $parsedPort -ge 1 -and $parsedPort -le 65535) {
                    $resolvedPort = $parsedPort
                }
            }
        }
    } catch {}
    return [PSCustomObject]@{ Host = $bindHost; UrlHost = $urlHost; Port = $resolvedPort }
}

$LauncherDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoDir     = Join-Path $LauncherDir 'billion-context-patched'
$EntryJs     = Join-Path $RepoDir 'dist\index.js'
$ConfigFile  = Join-Path $LauncherDir 'bili-antigravity.json'
$PidFile     = Join-Path $LauncherDir 'bili-proxy.pid'
$StopScript  = Join-Path $LauncherDir 'stop-bili-proxy.ps1'

$ConfigEndpoint = Resolve-BiliConfigEndpoint -Path $ConfigFile
$BindHost = $ConfigEndpoint.Host
$UrlHost  = $ConfigEndpoint.UrlHost
$ExplicitPort = $PSBoundParameters.ContainsKey('Port')
if (-not $ExplicitPort) {
    $Port = $ConfigEndpoint.Port
}

$HealthUrl    = "http://${UrlHost}:$Port/__bili/health"
$DashboardUrl = "http://${UrlHost}:$Port/__bili/"
$CloudCodeUrl = "http://${UrlHost}:$Port/bili/https://daily-cloudcode-pa.googleapis.com"
$AntigravityExe = Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe'

function Test-ProxyHealthy {
    try {
        $iwrParams = @{
            Uri             = $HealthUrl
            UseBasicParsing = $true
            TimeoutSec      = 2
            ErrorAction     = 'Stop'
        }
        if ($PSVersionTable.PSVersion.Major -ge 6) {
            $iwrParams.NoProxy = $true
        }
        $resp = Invoke-WebRequest @iwrParams
        return ($resp.StatusCode -eq 200)
    } catch {
        return $false
    }
}

function Get-ProxyHealth {
    try {
        $iwrParams = @{
            Uri             = $HealthUrl
            UseBasicParsing = $true
            TimeoutSec      = 2
            ErrorAction     = 'Stop'
        }
        if ($PSVersionTable.PSVersion.Major -ge 6) {
            $iwrParams.NoProxy = $true
        }
        $resp = Invoke-WebRequest @iwrParams
        if ($resp.StatusCode -ne 200) { return $null }
        if ($resp.Content) {
            try { return ($resp.Content | ConvertFrom-Json) } catch {}
        }
        return [PSCustomObject]@{ ok = $true }
    } catch {
        return $null
    }
}

function Get-PidFromFile {
    if (-not (Test-Path $PidFile)) { return $null }
    try {
        $rawPid = Get-Content -Path $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -eq $rawPid) { return $null }
        $cleanPid = $rawPid.Trim().TrimStart([char]0xFEFF)
        $parsedPid = 0
        if ([int]::TryParse($cleanPid, [ref]$parsedPid) -and $parsedPid -gt 0) {
            return $parsedPid
        }
    } catch {}
    return $null
}

function Test-IsBiliNodeProcess {
    param([int]$ProcessId)
    if ($ProcessId -le 0) { return $false }
    try {
        $proc = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
        if (-not $proc -or $proc.ProcessName -ne 'node') { return $false }
        $cimOne = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction SilentlyContinue
        return ($null -ne $cimOne -and $cimOne.CommandLine -and ($cimOne.CommandLine -like '*billion-context*' -or $cimOne.CommandLine -like '*bili*'))
    } catch {
        return $false
    }
}

function Get-PortListenerNodeProcess {
    foreach ($addr in @('127.0.0.1', '::1')) {
        try {
            $listeners = @(Get-NetTCPConnection -LocalAddress $addr -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
            foreach ($conn in $listeners) {
                $ownerPid = [int]$conn.OwningProcess
                if ($ownerPid -le 0) { continue }
                $ownerProc = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
                if ($ownerProc -and $ownerProc.ProcessName -eq 'node') {
                    # When CIM CommandLine is readable, reject unrelated node servers on this port.
                    # If CIM returns no record (e.g. restricted WMI or synthetic mock PID after /__bili/health passed),
                    # still allow returning the listener process.
                    $cim = Get-CimInstance Win32_Process -Filter "ProcessId = $ownerPid" -ErrorAction SilentlyContinue | Select-Object -First 1
                    if ($cim -and $cim.CommandLine -and (-not ($cim.CommandLine -like '*billion-context*' -or $cim.CommandLine -like '*bili*'))) {
                        continue
                    }
                    return $ownerProc
                }
            }
        } catch {}
    }
    return $null
}

function Get-ActiveProxyProcess {
    $listenerProc = Get-PortListenerNodeProcess
    if ($listenerProc) {
        return $listenerProc
    }
    $filePid = Get-PidFromFile
    if ($null -ne $filePid -and (Test-IsBiliNodeProcess -ProcessId $filePid)) {
        $fileProc = Get-Process -Id $filePid -ErrorAction SilentlyContinue
        if ($fileProc) {
            return $fileProc
        }
    }
    return $null
}

function Get-ProxyStaleReasons {
    param(
        [System.Diagnostics.Process]$ProxyProcess,
        [object]$Health = $null
    )
    $reasons = [System.Collections.Generic.List[string]]::new()
    if ($null -eq $ProxyProcess) {
        return $reasons.ToArray()
    }
    try {
        $startUtc = $ProxyProcess.StartTime.ToUniversalTime()
        if ((Test-Path $EntryJs) -and ((Get-Item $EntryJs).LastWriteTimeUtc -gt $startUtc)) {
            $reasons.Add('dist\index.js')
        }
        $restartReq = $false
        $reloadedUtc = $null
        if ($null -ne $Health) {
            $rawRestart = if ($Health -is [System.Collections.IDictionary]) {
                $Health['configRestartRequired']
            } elseif ($Health.PSObject.Properties['configRestartRequired']) {
                $Health.configRestartRequired
            } else {
                $null
            }
            if ($rawRestart -eq $true) {
                $restartReq = $true
            }
            $rawReloaded = if ($Health -is [System.Collections.IDictionary]) {
                $Health['lastConfigReloadedAt']
            } elseif ($Health.PSObject.Properties['lastConfigReloadedAt']) {
                $Health.lastConfigReloadedAt
            } else {
                $null
            }
            if ($null -ne $rawReloaded) {
                [long]$ms = 0
                if ([long]::TryParse([string]$rawReloaded, [ref]$ms) -and $ms -gt 0) {
                    $reloadedUtc = [System.DateTimeOffset]::FromUnixTimeMilliseconds($ms).UtcDateTime
                }
            }
        }
        if ($restartReq) {
            $reasons.Add('bili-antigravity.json (需重启生效)')
        } elseif (Test-Path $ConfigFile) {
            $cfgWriteUtc = (Get-Item $ConfigFile).LastWriteTimeUtc
            if ($cfgWriteUtc -gt $startUtc) {
                $coveredByHotReload = ($null -ne $reloadedUtc) -and ($reloadedUtc.AddSeconds(2) -ge $cfgWriteUtc)
                if (-not $coveredByHotReload) {
                    $reasons.Add('bili-antigravity.json')
                }
            }
        }
    } catch {}
    return $reasons.ToArray()
}

function Test-IsAntigravityProcessPath {
    param(
        [string]$ExecutablePath = '',
        [string]$CommandLine = ''
    )
    if ($ExecutablePath -and ($ExecutablePath -match '(?i)antigravity')) {
        return $true
    }
    if ($CommandLine -and ($CommandLine -match '(?i)antigravity')) {
        return $true
    }
    return $false
}

function Get-AntigravityLanguageServerProcesses {
    $procs = @(Get-Process -Name 'language_server' -ErrorAction SilentlyContinue)
    if ($procs.Count -eq 0) { return @() }
    $cimByPid = @{}
    try {
        $cimProcs = @(Get-CimInstance Win32_Process -Filter "Name='language_server.exe'" -ErrorAction SilentlyContinue)
        foreach ($c in $cimProcs) {
            $cid = [int]$c.ProcessId
            if ($cid -gt 0) { $cimByPid[$cid] = $c }
        }
    } catch {}
    $matched = [System.Collections.Generic.List[object]]::new()
    foreach ($p in $procs) {
        $procId = 0
        try { $procId = [int]$p.Id } catch { continue }
        $exePath = ''
        $cmdLine = ''
        if ($cimByPid.ContainsKey($procId)) {
            if ($cimByPid[$procId].ExecutablePath) { $exePath = [string]$cimByPid[$procId].ExecutablePath }
            if ($cimByPid[$procId].CommandLine) { $cmdLine = [string]$cimByPid[$procId].CommandLine }
        }
        if (-not $exePath) {
            try {
                if ($p.PSObject.Properties['Path'] -and $p.Path) { $exePath = [string]$p.Path }
            } catch {}
        }
        if (Test-IsAntigravityProcessPath -ExecutablePath $exePath -CommandLine $cmdLine) {
            $matched.Add($p)
        }
    }
    return $matched.ToArray()
}

function Test-HasResidualProxy {
    $filePid = Get-PidFromFile
    if ($null -ne $filePid -and (Test-IsBiliNodeProcess -ProcessId $filePid)) {
        return $true
    }
    try {
        $lingering = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -and $_.CommandLine -like '*billion-context-patched*dist*index.js*' })
        if ($lingering.Count -gt 0) {
            return $true
        }
    } catch {}
    foreach ($addr in @('127.0.0.1', '::1')) {
        try {
            $listeners = @(Get-NetTCPConnection -LocalAddress $addr -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
            foreach ($conn in $listeners) {
                $ownerPid = [int]$conn.OwningProcess
                if ($ownerPid -le 0) { continue }
                $ownerProc = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
                if (-not $ownerProc -or $ownerProc.ProcessName -ne 'node') { continue }
                $cimOne = Get-CimInstance Win32_Process -Filter "ProcessId=$ownerPid" -ErrorAction SilentlyContinue
                if ($cimOne -and $cimOne.CommandLine -and ($cimOne.CommandLine -like '*billion-context*' -or $cimOne.CommandLine -like '*bili*')) {
                    return $true
                }
            }
        } catch {}
    }
    return $false
}

function Read-StartupErrorTail {
    param(
        [string]$Path,
        [int]$MaxLines = 10,
        [int]$MaxChars = 600
    )
    if (-not $Path -or -not (Test-Path $Path)) { return '' }
    try {
        $fs = [System.IO.FileStream]::new(
            $Path,
            [System.IO.FileMode]::Open,
            [System.IO.FileAccess]::Read,
            [System.IO.FileShare]::ReadWrite
        )
        try {
            $sr = [System.IO.StreamReader]::new($fs, [System.Text.Encoding]::UTF8)
            try {
                $raw = $sr.ReadToEnd()
            } finally {
                $sr.Dispose()
            }
        } finally {
            $fs.Dispose()
        }
        if (-not $raw) { return '' }
        $lines = @($raw -split "`r?`n" | Where-Object { $_.Trim().Length -gt 0 })
        if ($lines.Count -eq 0) { return '' }
        $tail = @($lines | Select-Object -Last $MaxLines) -join "`n"
        if ($tail.Length -gt $MaxChars) {
            $tail = $tail.Substring($tail.Length - $MaxChars)
        }
        return $tail.Trim()
    } catch {
        return ''
    }
}

function Stop-ProxyClean {
    if (-not (Test-Path $StopScript)) {
        Fail-Exit "未找到停止脚本: $StopScript"
    }
    if ($ExplicitPort) {
        & $StopScript -Port $Port
    } else {
        & $StopScript
    }
    if ((Test-ProxyHealthy) -or (Test-HasResidualProxy)) {
        Fail-Exit "旧的 billion-context 代理进程未能彻底停止，已中止启动以避免 split-brain。请手动检查后重试。"
    }
}

function Start-BiliProxy {
    Write-Host "[1/2] 正在后台启动打补丁版 billion-context 代理 (${UrlHost}:$Port)..." -ForegroundColor Cyan
    $tempDir = [System.IO.Path]::GetTempPath()
    Get-ChildItem -Path $tempDir -Filter "bili-proxy-startup-$Port-*.err.log" -ErrorAction SilentlyContinue |
        ForEach-Object { Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue }
    $startupErrFile = Join-Path $tempDir "bili-proxy-startup-$Port-$PID.err.log"
    if (Test-Path $startupErrFile) {
        Remove-Item $startupErrFile -Force -ErrorAction SilentlyContinue
    }

    $prevAcpAutoUpdate = $env:ACP_AUTO_UPDATE
    $prevBiliAutoUpdate = $env:BILI_AUTO_UPDATE
    $proc = $null
    try {
        $env:ACP_AUTO_UPDATE = '0'
        $env:BILI_AUTO_UPDATE = '0'
        $proc = Start-Process -FilePath 'node' `
            -ArgumentList "`"$EntryJs`" start --port $Port --config `"$ConfigFile`" --no-auto-update" `
            -WorkingDirectory $RepoDir `
            -WindowStyle Hidden `
            -RedirectStandardError $startupErrFile `
            -PassThru
    } finally {
        if ($null -eq $prevAcpAutoUpdate) {
            Remove-Item Env:ACP_AUTO_UPDATE -ErrorAction SilentlyContinue
        } else {
            $env:ACP_AUTO_UPDATE = $prevAcpAutoUpdate
        }
        if ($null -eq $prevBiliAutoUpdate) {
            Remove-Item Env:BILI_AUTO_UPDATE -ErrorAction SilentlyContinue
        } else {
            $env:BILI_AUTO_UPDATE = $prevBiliAutoUpdate
        }
    }

    if (-not $proc) {
        Remove-Item $startupErrFile -Force -ErrorAction SilentlyContinue
        Fail-Exit "启动 node 代理进程失败。"
    }
    # Cache process handle early so ExitCode/HasExited stay reliable under Windows PowerShell 5.1.
    try { $null = $proc.Handle } catch {}
    [System.IO.File]::WriteAllText($PidFile, "$($proc.Id)`n", [System.Text.UTF8Encoding]::new($false))

    $ready = $false
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 500
        try { $proc.Refresh() } catch {}
        if ($proc.HasExited) {
            try { $null = $proc.WaitForExit(500) } catch {}
            $errSnippet = Read-StartupErrorTail -Path $startupErrFile
            Remove-Item $startupErrFile -Force -ErrorAction SilentlyContinue
            if (Test-Path $PidFile) {
                Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
            }
            $msg = "代理进程提前退出 (ExitCode=$($proc.ExitCode))，请检查日志: $LauncherDir\bili.log"
            if ($errSnippet) {
                $msg += "`n早期错误输出:`n$errSnippet"
            }
            Fail-Exit $msg
        }
        if (Test-ProxyHealthy) {
            $ready = $true
            break
        }
    }

    if (-not $ready) {
        try {
            $proc.Refresh()
            if (-not $proc.HasExited) {
                Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
                $null = $proc.WaitForExit(2000)
                $proc.Refresh()
            }
        } catch {}
        $errSnippet = Read-StartupErrorTail -Path $startupErrFile
        Remove-Item $startupErrFile -Force -ErrorAction SilentlyContinue
        if ($proc.HasExited -and (Test-Path $PidFile)) {
            Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
        }
        $msg = if ($proc.HasExited) {
            "等待代理就绪超时 (15s)，已清理未就绪进程，请检查日志: $LauncherDir\bili.log"
        } else {
            "等待代理就绪超时 (15s)，进程 (PID=$($proc.Id)) 仍未退出，已保留 PID 文件以便人工排查，请检查日志: $LauncherDir\bili.log"
        }
        if ($errSnippet) {
            $msg += "`n早期错误输出:`n$errSnippet"
        }
        Fail-Exit $msg
    }
    Write-Host "[OK] 代理已就绪 (PID=$($proc.Id))，控制台: $DashboardUrl" -ForegroundColor Green
}

if (-not (Test-Path $EntryJs)) {
    Fail-Exit "未找到编译产物: $EntryJs`n请先在 $RepoDir 运行 npm run build。"
}

if (-not $ProxyOnly -and -not (Test-Path $AntigravityExe)) {
    Fail-Exit "未找到 Antigravity.exe: $AntigravityExe"
}

# 1. Confirm Antigravity restart BEFORE touching any running proxy
$runningAgy = @(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue)
$runningLs  = @(Get-AntigravityLanguageServerProcesses)
$agyRunning = ($runningAgy.Count -gt 0 -or $runningLs.Count -gt 0)
$userApprovedAgyRestart = $false

if (-not $ProxyOnly -and $agyRunning) {
    Write-Host ""
    Write-Host "[WARN] 检测到 Antigravity 已在运行 (Antigravity=$($runningAgy.Count), language_server=$($runningLs.Count))。" -ForegroundColor Yellow
    Write-Host "       Electron 单实例机制会导致新窗口复用旧进程，从而吃不到 CLOUD_CODE_URL 代理变量！" -ForegroundColor Yellow

    $doClose = $Restart.IsPresent
    if (-not $doClose) {
        if ($Gui) {
            $res = Show-GuiMessage -Message "检测到 Antigravity 已在运行。`n`n由于单实例机制，必须先关闭现有窗口才能以压缩代理模式启动。`n`n是否立即关闭当前 Antigravity 并重启？" -Buttons 36
            if ($res -eq 6) {
                $doClose = $true
            }
        } else {
            $ans = Read-Host "是否现在关闭现有 Antigravity 并以压缩代理模式重新启动？[y/N]"
            if ($ans -match '^(y|yes)$') {
                $doClose = $true
            }
        }
    }

    if (-not $doClose) {
        $healthInfo = Get-ProxyHealth
        if ($null -ne $healthInfo) {
            $staleReasons = @(Get-ProxyStaleReasons -ProxyProcess (Get-ActiveProxyProcess) -Health $healthInfo)
            if ($staleReasons.Count -gt 0) {
                Write-Host "[WARN] 检测到 $($staleReasons -join '、') 已更新，但 Antigravity 仍在运行且未重启，当前代理保持运行。" -ForegroundColor Yellow
                Write-Host "       下次带 -RestartProxy 参数运行，或重启 Antigravity 后即可生效。" -ForegroundColor Yellow
            }
            if (-not $Gui) {
                Write-Host "[CANCEL] 已取消。请手动完全退出 Antigravity 后，再双击本脚本启动。" -ForegroundColor Cyan
                Write-Host "         （本地代理已在后台保持运行，如需关闭可运行 stop-bili-proxy.cmd）" -ForegroundColor DarkGray
            }
        } elseif (-not $Gui) {
            Write-Host "[CANCEL] 已取消。请手动完全退出 Antigravity 后，再双击本脚本启动。" -ForegroundColor Cyan
        }
        exit 0
    }

    $userApprovedAgyRestart = $true
    Write-Host "[INFO] 正在退出已有 Antigravity 进程..." -ForegroundColor Cyan
    $runningAgy | ForEach-Object { try { $_.CloseMainWindow() | Out-Null } catch {} }
    Start-Sleep -Seconds 2
    Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    foreach ($lsProc in @(Get-AntigravityLanguageServerProcesses)) {
        Stop-Process -Id $lsProc.Id -Force -ErrorAction SilentlyContinue
    }

    for ($w = 0; $w -lt 10; $w++) {
        $left = @(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue) + @(Get-AntigravityLanguageServerProcesses)
        if ($left.Count -eq 0) { break }
        Start-Sleep -Milliseconds 500
    }
    $agyRunning = ((@(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue).Count + @(Get-AntigravityLanguageServerProcesses).Count) -gt 0)
}

# 2. Start, reuse, or cleanly restart patched bili proxy (staleness check + anti-split-brain)
$healthInfo = Get-ProxyHealth
if ($null -ne $healthInfo) {
    $proxyStale = $false
    $staleReasons = @()
    if (-not $RestartProxy) {
        $staleReasons = @(Get-ProxyStaleReasons -ProxyProcess (Get-ActiveProxyProcess) -Health $healthInfo)
        $proxyStale = ($staleReasons.Count -gt 0)
    }

    $shouldRestartProxy = $RestartProxy.IsPresent -or ($proxyStale -and ((-not $agyRunning) -or $userApprovedAgyRestart))
    if ($shouldRestartProxy) {
        if ($RestartProxy) {
            Write-Host "[INFO] 已指定 -RestartProxy，正在重启本地 billion-context 代理..." -ForegroundColor Cyan
        } else {
            Write-Host "[INFO] 检测到 $($staleReasons -join '、') 较当前代理启动时间更新，正在重启代理..." -ForegroundColor Cyan
        }
        Stop-ProxyClean
        Start-BiliProxy
    } else {
        Write-Host "[OK] 本地 billion-context 代理已在 ${UrlHost}:$Port 运行。" -ForegroundColor Green
        if ($proxyStale) {
            Write-Host "[WARN] 检测到 $($staleReasons -join '、') 已更新，但当前仍有 Antigravity 在运行，未强杀正在服役的代理。" -ForegroundColor Yellow
            Write-Host "       下次带 -RestartProxy 参数运行，或重启 Antigravity 后即可生效。" -ForegroundColor Yellow
        }
    }
} else {
    if (Test-HasResidualProxy) {
        Write-Host "[WARN] 检测到残留或异常的 billion-context 代理进程，先执行清理以防 split-brain..." -ForegroundColor Yellow
        Stop-ProxyClean
    }
    Start-BiliProxy
}

if ($ProxyOnly) {
    Write-Host "[DONE] 仅启动代理模式完成。" -ForegroundColor Green
    exit 0
}

# 3. Launch Antigravity desktop with isolated CLOUD_CODE_URL
Write-Host "[2/2] 正在以隔离环境变量启动 Antigravity 桌面版..." -ForegroundColor Cyan
Write-Host "      CLOUD_CODE_URL=$CloudCodeUrl" -ForegroundColor DarkGray

$agyPsi = [System.Diagnostics.ProcessStartInfo]::new()
$agyPsi.FileName = $AntigravityExe
$agyPsi.Arguments = '--remote-debugging-port=0'
$agyPsi.WorkingDirectory = Split-Path -Parent $AntigravityExe
$agyPsi.UseShellExecute = $false
$agyPsi.Environment['CLOUD_CODE_URL'] = $CloudCodeUrl

$agyProc = [System.Diagnostics.Process]::Start($agyPsi)
if (-not $agyProc) {
    Fail-Exit "启动 Antigravity 失败。"
}

Write-Host ""
Write-Host "[OK] Antigravity 已通过 billion-context 压缩代理启动！" -ForegroundColor Green
Write-Host "     实时监控面板 : $DashboardUrl" -ForegroundColor White
Write-Host "     代理日志文件 : $LauncherDir\bili.log" -ForegroundColor White
Write-Host "     切回官方直连 : 退出 Antigravity 后直接点原来的图标打开即可。" -ForegroundColor DarkGray
