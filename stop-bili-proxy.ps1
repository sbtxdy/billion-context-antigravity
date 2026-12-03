param(
    [int]$Port = 8787,
    [int]$GracefulTimeoutMs = 15000
)

$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$LauncherDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$PidFile     = Join-Path $LauncherDir 'bili-proxy.pid'
$ShutdownUrl = "http://127.0.0.1:$Port/__bili/shutdown"

function Test-IsBiliCommandLine {
    param([string]$CommandLine)
    return ($CommandLine -and ($CommandLine -like '*billion-context*' -or $CommandLine -like '*bili*'))
}

function Get-BiliProxyPids {
    $pidSet = [System.Collections.Generic.HashSet[int]]::new()

    # Build a node.exe CIM table first so all three discovery branches verify CommandLine
    # and never force-kill an unrelated node.exe process on stale PID reuse.
    $nodeCimByPid = @{}
    try {
        $nodeCimProcs = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue)
        foreach ($p in $nodeCimProcs) {
            $procId = [int]$p.ProcessId
            if ($procId -gt 0) {
                $nodeCimByPid[$procId] = $p
                # 2. node.exe processes whose command line matches *billion-context-patched*dist*index.js*
                if ($p.CommandLine -and $p.CommandLine -like '*billion-context-patched*dist*index.js*') {
                    $null = $pidSet.Add($procId)
                }
            }
        }
    } catch {}

    # 1. PID recorded in pid file (node only AND command line must belong to billion-context/bili)
    if (Test-Path $PidFile) {
        $rawPid = Get-Content -Path $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -ne $rawPid) {
            $cleanPid = $rawPid.Trim().TrimStart([char]0xFEFF)
            $parsedPid = 0
            if ([int]::TryParse($cleanPid, [ref]$parsedPid) -and $parsedPid -gt 0) {
                $pidProc = Get-Process -Id $parsedPid -ErrorAction SilentlyContinue
                if ($pidProc -and $pidProc.ProcessName -eq 'node') {
                    $cmdLine = $null
                    if ($nodeCimByPid.ContainsKey($parsedPid)) {
                        $cmdLine = $nodeCimByPid[$parsedPid].CommandLine
                    } else {
                        try {
                            $cimOne = Get-CimInstance Win32_Process -Filter "ProcessId=$parsedPid" -ErrorAction SilentlyContinue
                            if ($cimOne) { $cmdLine = $cimOne.CommandLine }
                        } catch {}
                    }
                    if (Test-IsBiliCommandLine -CommandLine $cmdLine) {
                        $null = $pidSet.Add($parsedPid)
                    }
                }
            }
        }
    }

    # 3. Processes listening on 127.0.0.1:$Port (node only, command line must contain billion-context or bili)
    try {
        $listeners = @(Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
        foreach ($conn in $listeners) {
            $ownerPid = [int]$conn.OwningProcess
            if ($ownerPid -le 0) { continue }
            $ownerProc = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
            if (-not $ownerProc -or $ownerProc.ProcessName -ne 'node') { continue }

            $cmdLine = $null
            if ($nodeCimByPid.ContainsKey($ownerPid)) {
                $cmdLine = $nodeCimByPid[$ownerPid].CommandLine
            } else {
                $cimOne = Get-CimInstance Win32_Process -Filter "ProcessId=$ownerPid" -ErrorAction SilentlyContinue
                if ($cimOne) { $cmdLine = $cimOne.CommandLine }
            }

            if (Test-IsBiliCommandLine -CommandLine $cmdLine) {
                $null = $pidSet.Add($ownerPid)
            }
        }
    } catch {}

    $result = [System.Collections.Generic.List[int]]::new()
    foreach ($item in $pidSet) {
        $result.Add($item)
    }
    return $result.ToArray()
}

function Test-PortListening {
    param([int]$ListenPort)
    try {
        $conns = @(Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $ListenPort -State Listen -ErrorAction SilentlyContinue)
        return ($conns.Count -gt 0)
    } catch {
        return $false
    }
}

$stopped = $false
$shutdownRequested = $false
$initialPids = @(Get-BiliProxyPids)

# 1. Try graceful HTTP shutdown first
try {
    $resp = Invoke-WebRequest -Uri $ShutdownUrl -Method Post -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
    if ($resp -and $resp.StatusCode -ge 200 -and $resp.StatusCode -lt 300) {
        $shutdownRequested = $true
        $stopped = $true
    }
} catch {}

# 2. Wait up to $GracefulTimeoutMs (default 15s > server 10s drain window) using wall-clock timing
if ($shutdownRequested -or $initialPids.Count -gt 0) {
    $drainWatch = [System.Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        $remaining = @(Get-BiliProxyPids)
        $portBusy = Test-PortListening -ListenPort $Port
        if ($remaining.Count -eq 0 -and -not $portBusy) {
            break
        }
        $leftMs = $GracefulTimeoutMs - [int]$drainWatch.ElapsedMilliseconds
        if ($leftMs -le 0) {
            break
        }
        if ($leftMs -lt 300) {
            Start-Sleep -Milliseconds $leftMs
        } else {
            Start-Sleep -Milliseconds 300
        }
    }
    $drainWatch.Stop()
}

# 3. Force-stop any lingering target PIDs, then poll up to 2s to confirm exit and port release
$remaining = @(Get-BiliProxyPids)
if ($remaining.Count -gt 0) {
    foreach ($targetPid in $remaining) {
        Stop-Process -Id $targetPid -Force -ErrorAction SilentlyContinue
        $stopped = $true
    }
    for ($j = 0; $j -lt 10; $j++) {
        $stillLeft = @(Get-BiliProxyPids)
        $portBusy = Test-PortListening -ListenPort $Port
        if ($stillLeft.Count -eq 0 -and -not $portBusy) {
            break
        }
        Start-Sleep -Milliseconds 200
    }
}

$afterPids = @(Get-BiliProxyPids)
if ($initialPids.Count -gt 0 -and $afterPids.Count -lt $initialPids.Count) {
    $stopped = $true
}

# 4. Clean up PID file only after all proxy processes have exited
if ($afterPids.Count -eq 0) {
    if (Test-Path $PidFile) {
        Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
    }
} else {
    try {
        [System.IO.File]::WriteAllText($PidFile, "$($afterPids[0])`n", [System.Text.UTF8Encoding]::new($false))
    } catch {}
}

if ($afterPids.Count -gt 0) {
    Write-Host "[WARN] 仍有残留 billion-context 代理进程未能退出 (PID=$($afterPids -join ', '))，已保留 bili-proxy.pid 以便排查。" -ForegroundColor Yellow
} elseif ($stopped) {
    Write-Host "[OK] billion-context 本地代理已停止。" -ForegroundColor Green
} else {
    Write-Host "[INFO] 未检测到正在运行的 billion-context 本地代理。" -ForegroundColor Cyan
}
