param(
    [int]$Port = 8787,
    [int]$GracefulTimeoutMs = 25000,
    [switch]$CompactDb
)

$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Invoke-DirectLoopbackRequest {
    param([hashtable]$Options)
    $request = [System.Net.HttpWebRequest]::Create([uri]$Options.Uri)
    $request.Proxy = $null
    $request.AllowAutoRedirect = $false
    $request.Timeout = 1000 * $Options.TimeoutSec
    $request.ReadWriteTimeout = $request.Timeout
    if ($Options.Method) { $request.Method = $Options.Method }
    if ($Options.ContentType) { $request.ContentType = $Options.ContentType }
    if ($Options.ContainsKey('Body')) {
        $bytes = [Text.Encoding]::UTF8.GetBytes([string]$Options.Body)
        $request.ContentLength = $bytes.Length
        $stream = $request.GetRequestStream()
        try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
    }
    try { $response = $request.GetResponse() } catch [System.Net.WebException] {
        $response = $_.Exception.Response
        if ($null -eq $response) { throw }
    }
    try {
        $reader = [IO.StreamReader]::new($response.GetResponseStream())
        try {
            return [PSCustomObject]@{ StatusCode = [int]$response.StatusCode; Content = $reader.ReadToEnd() }
        } finally { $reader.Dispose() }
    } finally { $response.Dispose() }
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
$ConfigFile  = Join-Path $LauncherDir 'bili-antigravity.json'
$PidFile     = Join-Path $LauncherDir 'bili-proxy.pid'

$ConfigEndpoint = Resolve-BiliConfigEndpoint -Path $ConfigFile
$UrlHost = $ConfigEndpoint.UrlHost
if (-not $PSBoundParameters.ContainsKey('Port')) {
    $Port = $ConfigEndpoint.Port
}
$ShutdownUrl = "http://${UrlHost}:$Port/__bili/shutdown"

function Test-IsBiliCommandLine {
    param([string]$CommandLine)
    return ($CommandLine -and ($CommandLine -like '*billion-context*' -or $CommandLine -like '*bili*'))
}

function Test-IsMockedNetTcpCommand {
    $fn = Get-Item -Path 'Function:\Get-NetTCPConnection' -ErrorAction SilentlyContinue
    return ($null -ne $fn -and [string]::IsNullOrEmpty($fn.ModuleName))
}

function Get-FastLoopbackListenAddresses {
    param([int]$ListenPort)
    $found = [System.Collections.Generic.List[string]]::new()
    try {
        $endpoints = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
        $hasV4 = $false
        $hasV6 = $false
        foreach ($ep in $endpoints) {
            if ($ep.Port -ne $ListenPort) { continue }
            $ip = $ep.Address
            if ($ip.Equals([System.Net.IPAddress]::Loopback)) {
                $hasV4 = $true
            } elseif ($ip.Equals([System.Net.IPAddress]::IPv6Loopback)) {
                $hasV6 = $true
            }
        }
        if ($hasV4) { $found.Add('127.0.0.1') }
        if ($hasV6) { $found.Add('::1') }
        return $found.ToArray()
    } catch {
        return @('127.0.0.1', '::1')
    }
}

function Get-NetstatLoopbackListeners {
    param([string[]]$Protocols = @('tcp', 'tcpv6'))
    $rows = [System.Collections.Generic.List[object]]::new()
    $allOk = $true
    foreach ($proto in @($Protocols)) {
        try {
            $lines = @(& netstat.exe -ano -p $proto 2>$null)
            if ($LASTEXITCODE -ne 0) {
                $allOk = $false
                continue
            }
            foreach ($line in $lines) {
                if (-not $line) { continue }
                if ($proto -eq 'tcp') {
                    $m = [regex]::Match($line, '^\s*TCP\s+127\.0\.0\.1:(\d+)\s+\S+:0\s+\S+\s+(\d+)\s*$')
                    if ($m.Success) {
                        $rows.Add([PSCustomObject]@{
                            LocalAddress  = '127.0.0.1'
                            LocalPort     = [int]$m.Groups[1].Value
                            OwningProcess = [int]$m.Groups[2].Value
                        })
                    }
                } else {
                    $m = [regex]::Match($line, '^\s*TCP\s+\[::1\]:(\d+)\s+\S+:0\s+\S+\s+(\d+)\s*$')
                    if ($m.Success) {
                        $rows.Add([PSCustomObject]@{
                            LocalAddress  = '::1'
                            LocalPort     = [int]$m.Groups[1].Value
                            OwningProcess = [int]$m.Groups[2].Value
                        })
                    }
                }
            }
        } catch {
            $allOk = $false
        }
    }
    return [PSCustomObject]@{ Ok = $allOk; Rows = $rows.ToArray() }
}

function Get-LoopbackPortListeners {
    param([int]$ListenPort)
    $results = [System.Collections.Generic.List[object]]::new()
    if (Test-IsMockedNetTcpCommand) {
        foreach ($addr in @('127.0.0.1', '::1')) {
            try {
                $conns = @(Get-NetTCPConnection -LocalAddress $addr -LocalPort $ListenPort -State Listen -ErrorAction SilentlyContinue)
                foreach ($c in $conns) {
                    if ($null -ne $c) { $results.Add($c) }
                }
            } catch {}
        }
        return $results.ToArray()
    }
    $activeAddrs = @(Get-FastLoopbackListenAddresses -ListenPort $ListenPort)
    if ($activeAddrs.Count -eq 0) {
        return @()
    }
    $protos = [System.Collections.Generic.List[string]]::new()
    if ($activeAddrs -contains '127.0.0.1') { $protos.Add('tcp') }
    if ($activeAddrs -contains '::1') { $protos.Add('tcpv6') }
    $snap = Get-NetstatLoopbackListeners -Protocols $protos.ToArray()
    if ($snap.Ok) {
        $matched = @($snap.Rows | Where-Object { $_.LocalPort -eq $ListenPort })
        if ($matched.Count -gt 0) {
            return $matched
        }
    }
    foreach ($addr in $activeAddrs) {
        try {
            $conns = @(Get-NetTCPConnection -LocalAddress $addr -LocalPort $ListenPort -State Listen -ErrorAction SilentlyContinue)
            foreach ($c in $conns) {
                if ($null -ne $c) { $results.Add($c) }
            }
        } catch {}
    }
    return $results.ToArray()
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

    # 3. Processes listening on loopback:$Port (node only, command line must contain billion-context or bili)
    $netTcpFn = Get-Item -Path 'Function:\Get-NetTCPConnection' -ErrorAction SilentlyContinue
    $useFastNet = (-not ($null -ne $netTcpFn -and [string]::IsNullOrEmpty($netTcpFn.ModuleName))) -and ($null -ne (Get-Command Get-LoopbackPortListeners -ErrorAction SilentlyContinue))
    $portListeners = [System.Collections.Generic.List[object]]::new()
    if ($useFastNet) {
        foreach ($c in @(Get-LoopbackPortListeners -ListenPort $Port)) {
            if ($null -ne $c) { $portListeners.Add($c) }
        }
    } else {
        foreach ($addr in @('127.0.0.1', '::1')) {
            try {
                foreach ($c in @(Get-NetTCPConnection -LocalAddress $addr -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) {
                    if ($null -ne $c) { $portListeners.Add($c) }
                }
            } catch {}
        }
    }
    foreach ($conn in $portListeners) {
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

    $result = [System.Collections.Generic.List[int]]::new()
    foreach ($item in $pidSet) {
        $result.Add($item)
    }
    return $result.ToArray()
}

function Test-PortListening {
    param([int]$ListenPort)
    $netTcpFn = Get-Item -Path 'Function:\Get-NetTCPConnection' -ErrorAction SilentlyContinue
    $useFastNet = (-not ($null -ne $netTcpFn -and [string]::IsNullOrEmpty($netTcpFn.ModuleName))) -and ($null -ne (Get-Command Get-FastLoopbackListenAddresses -ErrorAction SilentlyContinue))
    if ($useFastNet) {
        return (@(Get-FastLoopbackListenAddresses -ListenPort $ListenPort).Count -gt 0)
    }
    foreach ($addr in @('127.0.0.1', '::1')) {
        try {
            $conns = @(Get-NetTCPConnection -LocalAddress $addr -LocalPort $ListenPort -State Listen -ErrorAction SilentlyContinue)
            if ($conns.Count -gt 0) {
                return $true
            }
        } catch {}
    }
    return $false
}

function Get-UnverifiedListenerNodePids {
    param([int[]]$Ports)
    $unverified = [System.Collections.Generic.HashSet[int]]::new()
    $netTcpFn = Get-Item -Path 'Function:\Get-NetTCPConnection' -ErrorAction SilentlyContinue
    $useFastNet = (-not ($null -ne $netTcpFn -and [string]::IsNullOrEmpty($netTcpFn.ModuleName))) -and ($null -ne (Get-Command Get-LoopbackPortListeners -ErrorAction SilentlyContinue))
    foreach ($p in @($Ports)) {
        if ($p -lt 1 -or $p -gt 65535) { continue }
        $portListeners = [System.Collections.Generic.List[object]]::new()
        if ($useFastNet) {
            foreach ($c in @(Get-LoopbackPortListeners -ListenPort $p)) {
                if ($null -ne $c) { $portListeners.Add($c) }
            }
        } else {
            foreach ($addr in @('127.0.0.1', '::1')) {
                try {
                    foreach ($c in @(Get-NetTCPConnection -LocalAddress $addr -LocalPort $p -State Listen -ErrorAction SilentlyContinue)) {
                        if ($null -ne $c) { $portListeners.Add($c) }
                    }
                } catch {}
            }
        }
        foreach ($conn in $portListeners) {
            $ownerPid = [int]$conn.OwningProcess
            if ($ownerPid -le 0) { continue }
            $ownerProc = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
            if (-not $ownerProc -or $ownerProc.ProcessName -ne 'node') { continue }
            $cmdLine = $null
            try {
                $cimOne = Get-CimInstance Win32_Process -Filter "ProcessId=$ownerPid" -ErrorAction SilentlyContinue
                if ($cimOne) { $cmdLine = $cimOne.CommandLine }
            } catch {}
            if ([string]::IsNullOrWhiteSpace($cmdLine)) {
                $null = $unverified.Add($ownerPid)
            }
        }
    }
    if ($unverified.Count -eq 0 -and (Test-Path $PidFile) -and (Test-AnyPortListening -Ports $Ports)) {
        $rawPid = Get-Content -Path $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -ne $rawPid) {
            $cleanPid = $rawPid.Trim().TrimStart([char]0xFEFF)
            $parsedPid = 0
            if ([int]::TryParse($cleanPid, [ref]$parsedPid) -and $parsedPid -gt 0) {
                $pidProc = Get-Process -Id $parsedPid -ErrorAction SilentlyContinue
                if ($pidProc -and $pidProc.ProcessName -eq 'node') {
                    $cmdLine = $null
                    try {
                        $cimOne = Get-CimInstance Win32_Process -Filter "ProcessId=$parsedPid" -ErrorAction SilentlyContinue
                        if ($cimOne) { $cmdLine = $cimOne.CommandLine }
                    } catch {}
                    if ([string]::IsNullOrWhiteSpace($cmdLine)) {
                        $null = $unverified.Add($parsedPid)
                    }
                }
            }
        }
    }
    $out = [System.Collections.Generic.List[int]]::new()
    foreach ($id in $unverified) { $out.Add($id) }
    return $out.ToArray()
}

function ConvertTo-LoopbackUrlHost {
    param([string]$Address)
    if (-not $Address) { return $null }
    $h = $Address.Trim().Trim('[', ']').ToLowerInvariant()
    if ($h -in @('127.0.0.1', 'localhost')) { return $h }
    if ($h -eq '::1') { return '[::1]' }
    return $null
}

function Test-AnyPortListening {
    param([int[]]$Ports)
    foreach ($p in @($Ports)) {
        if ($p -ge 1 -and $p -le 65535 -and (Test-PortListening -ListenPort $p)) {
            return $true
        }
    }
    return $false
}

function Get-BiliShutdownCandidates {
    param(
        [int[]]$ProxyPids,
        [string]$DefaultUrlHost,
        [int]$DefaultPort
    )
    $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    $liveList = [System.Collections.Generic.List[object]]::new()
    $netTcpFn = Get-Item -Path 'Function:\Get-NetTCPConnection' -ErrorAction SilentlyContinue
    $netTcpMocked = ($null -ne $netTcpFn -and [string]::IsNullOrEmpty($netTcpFn.ModuleName))
    $useFastSnap = $false
    $fastRows = @()
    if ((-not $netTcpMocked) -and @($ProxyPids).Count -gt 0 -and ($null -ne (Get-Command Get-NetstatLoopbackListeners -ErrorAction SilentlyContinue))) {
        $snap = Get-NetstatLoopbackListeners
        if ($snap.Ok) {
            $useFastSnap = $true
            $fastRows = @($snap.Rows)
        }
    }
    $netTcpAvailable = if ($useFastSnap) { $false } else { ($null -ne (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue)) }

    $cimByPid = @{}
    if (@($ProxyPids).Count -gt 0) {
        try {
            $cimNodes = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue)
            foreach ($p in $cimNodes) {
                $cid = [int]$p.ProcessId
                if ($cid -gt 0) { $cimByPid[$cid] = $p }
            }
        } catch {}
    }

    foreach ($procId in @($ProxyPids)) {
        if ($procId -le 0) { continue }
        $pidHasSocketEntry = $false
        if ($useFastSnap) {
            foreach ($conn in @($fastRows | Where-Object { $_.OwningProcess -eq $procId })) {
                $lp = [int]$conn.LocalPort
                if ($lp -lt 1 -or $lp -gt 65535) { continue }
                $epHost = ConvertTo-LoopbackUrlHost -Address ([string]$conn.LocalAddress)
                if ($epHost) {
                    $pidHasSocketEntry = $true
                    $key = "${epHost}:$lp"
                    if ($seen.Add($key)) {
                        $liveList.Add([PSCustomObject]@{ UrlHost = $epHost; Port = $lp; Source = 'live' })
                    }
                }
            }
        } elseif ($netTcpAvailable) {
            try {
                $ownedConns = @(Get-NetTCPConnection -State Listen -OwningProcess $procId -ErrorAction Stop)
                foreach ($conn in $ownedConns) {
                    if ($null -eq $conn -or -not $conn.PSObject.Properties['LocalPort']) { continue }
                    $lp = 0
                    if (-not [int]::TryParse(([string]$conn.LocalPort).Trim(), [ref]$lp) -or $lp -lt 1 -or $lp -gt 65535) { continue }
                    $la = if ($conn.PSObject.Properties['LocalAddress'] -and $conn.LocalAddress) { [string]$conn.LocalAddress } else { '127.0.0.1' }
                    $epHost = ConvertTo-LoopbackUrlHost -Address $la
                    if ($epHost) {
                        $pidHasSocketEntry = $true
                        $key = "${epHost}:$lp"
                        if ($seen.Add($key)) {
                            $liveList.Add([PSCustomObject]@{ UrlHost = $epHost; Port = $lp; Source = 'live' })
                        }
                    }
                }
            } catch {}
        }

        if (-not $pidHasSocketEntry) {
            $cmdLine = $null
            if ($cimByPid.ContainsKey($procId)) {
                $cmdLine = $cimByPid[$procId].CommandLine
            } else {
                try {
                    $cimOne = Get-CimInstance Win32_Process -Filter "ProcessId=$procId" -ErrorAction SilentlyContinue
                    if ($cimOne) { $cmdLine = $cimOne.CommandLine }
                } catch {}
            }
            if ($cmdLine) {
                $portMatch = [regex]::Match($cmdLine, '(?:^|\s)(?:--port(?:\s+|=)|-p\s+)(\d{1,5})(?=\s|$)')
                if ($portMatch.Success) {
                    $cmdPort = 0
                    if ([int]::TryParse($portMatch.Groups[1].Value, [ref]$cmdPort) -and $cmdPort -ge 1 -and $cmdPort -le 65535) {
                        $cmdUrlHost = $DefaultUrlHost
                        $hostMatch = [regex]::Match($cmdLine, '(?:^|\s)--host(?:\s+|=)["'']?([^\s"'']+)["'']?(?=\s|$)')
                        if ($hostMatch.Success) {
                            $parsedHost = ConvertTo-LoopbackUrlHost -Address $hostMatch.Groups[1].Value
                            if ($parsedHost) { $cmdUrlHost = $parsedHost }
                        }
                        # Verify ownership via socket table when available so a stale/mock CLI port
                        # never sends shutdown to an unrelated live proxy on another port.
                        $allowCmdEndpoint = ((-not $useFastSnap) -and (-not $netTcpAvailable))
                        if ($useFastSnap) {
                            $probeAddrs = if ($cmdUrlHost -eq '[::1]') { @('::1') } else { @('127.0.0.1', '::1') }
                            foreach ($c in @($fastRows | Where-Object { $_.LocalPort -eq $cmdPort -and ($probeAddrs -contains $_.LocalAddress) })) {
                                if ([int]$c.OwningProcess -eq $procId) {
                                    $allowCmdEndpoint = $true
                                    if ($c.LocalAddress -eq '::1') { $cmdUrlHost = '[::1]' }
                                }
                            }
                        } elseif ($netTcpAvailable) {
                            $probeAddrs = if ($cmdUrlHost -eq '[::1]') { @('::1') } else { @('127.0.0.1', '::1') }
                            $probeError = $false
                            $ownedByOther = $false
                            foreach ($addr in $probeAddrs) {
                                try {
                                    $conns = @(Get-NetTCPConnection -LocalAddress $addr -LocalPort $cmdPort -State Listen -ErrorAction Stop)
                                    foreach ($c in $conns) {
                                        if (-not $c) { continue }
                                        $ownerPid = [int]$c.OwningProcess
                                        if ($ownerPid -eq $procId) {
                                            $allowCmdEndpoint = $true
                                            if ($addr -eq '::1') { $cmdUrlHost = '[::1]' }
                                        } elseif ($ownerPid -gt 0) {
                                            $ownedByOther = $true
                                        }
                                    }
                                } catch {
                                    $isNotFound = ($_.CategoryInfo.Category -eq 'ObjectNotFound') -or ($_.FullyQualifiedErrorId -like '*NoMatchingMSNetTCPConnection*')
                                    if (-not $isNotFound) {
                                        $probeError = $true
                                    }
                                }
                            }
                            if (-not $allowCmdEndpoint -and -not $ownedByOther -and $probeError) {
                                $allowCmdEndpoint = $true
                            }
                        }
                        if ($allowCmdEndpoint) {
                            $key = "${cmdUrlHost}:$cmdPort"
                            if ($seen.Add($key)) {
                                $liveList.Add([PSCustomObject]@{ UrlHost = $cmdUrlHost; Port = $cmdPort; Source = 'live' })
                            }
                        }
                    }
                }
            }
        }
    }

    $defaultKey = "${DefaultUrlHost}:$DefaultPort"
    if ($seen.Add($defaultKey)) {
        $liveList.Add([PSCustomObject]@{ UrlHost = $DefaultUrlHost; Port = $DefaultPort; Source = 'config' })
    }
    return $liveList.ToArray()
}

$stopped = $false
$shutdownRequested = $false
$initialPids = @(Get-BiliProxyPids)
$shutdownCandidates = @(Get-BiliShutdownCandidates -ProxyPids $initialPids -DefaultUrlHost $UrlHost -DefaultPort $Port)
$watchPortSet = [System.Collections.Generic.HashSet[int]]::new()
$null = $watchPortSet.Add($Port)
foreach ($ep in $shutdownCandidates) {
    if ($ep.Port -ge 1 -and $ep.Port -le 65535) {
        $null = $watchPortSet.Add([int]$ep.Port)
    }
}
$watchPorts = [System.Collections.Generic.List[int]]::new()
foreach ($wp in $watchPortSet) { $watchPorts.Add($wp) }
$watchPortArr = $watchPorts.ToArray()

# 1. Try graceful HTTP shutdown first (prefer actual listening endpoints of live proxy PIDs)
foreach ($ep in $shutdownCandidates) {
    if ($shutdownRequested -and $ep.Source -eq 'config' -and -not (Test-PortListening -ListenPort $ep.Port)) {
        continue
    }
    $epUrl = "http://$($ep.UrlHost):$($ep.Port)/__bili/shutdown"
    try {
        $iwrParams = @{
            Uri             = $epUrl
            Method          = 'Post'
            UseBasicParsing = $true
            TimeoutSec      = 3
            ErrorAction     = 'Stop'
        }
        if ($PSVersionTable.PSVersion.Major -ge 6) {
            $iwrParams.NoProxy = $true
            $resp = Invoke-WebRequest @iwrParams
        } else {
            $resp = Invoke-DirectLoopbackRequest $iwrParams
        }
        if ($resp -and $resp.StatusCode -ge 200 -and $resp.StatusCode -lt 300) {
            $shutdownRequested = $true
            $stopped = $true
        }
    } catch {}
}

# 2. Wait up to $GracefulTimeoutMs (default 25s, covering server 10s drain window + first extension) using wall-clock timing
if ($shutdownRequested -or $initialPids.Count -gt 0) {
    $drainWatch = [System.Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        $remaining = @(Get-BiliProxyPids)
        $portBusy = Test-AnyPortListening -Ports $watchPortArr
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
        $portBusy = Test-AnyPortListening -Ports $watchPortArr
        if ($stillLeft.Count -eq 0 -and -not $portBusy) {
            break
        }
        Start-Sleep -Milliseconds 200
    }
}

$afterPids = @(Get-BiliProxyPids)
$unverifiedNodePids = @(Get-UnverifiedListenerNodePids -Ports $watchPortArr)
if ($initialPids.Count -gt 0 -and $afterPids.Count -lt $initialPids.Count) {
    $stopped = $true
}

# 4. Clean up PID file and startup stderr temp logs only after all verified and unverified node listeners have exited
if ($afterPids.Count -eq 0 -and $unverifiedNodePids.Count -eq 0) {
    if (Test-Path $PidFile) {
        Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
    }
    $tempDir = [System.IO.Path]::GetTempPath()
    foreach ($wp in $watchPortArr) {
        Get-ChildItem -Path $tempDir -Filter "bili-proxy-startup-$wp-*.err.log" -ErrorAction SilentlyContinue |
            ForEach-Object { Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue }
    }
} elseif ($afterPids.Count -gt 0) {
    try {
        [System.IO.File]::WriteAllText($PidFile, "$($afterPids[0])`n", [System.Text.UTF8Encoding]::new($false))
    } catch {}
}

function Resolve-BiliSessionsDbPath {
    param(
        [string]$ConfigPath,
        [string]$LauncherRoot
    )
    # Match src/paths.ts precedence: BILI_SESSIONS_DIR > config.sessions.dir > XDG_DATA_HOME > ~/.local/share
    if (-not [string]::IsNullOrWhiteSpace($env:BILI_SESSIONS_DIR)) {
        return (Join-Path $env:BILI_SESSIONS_DIR.Trim() 'index.db')
    }
    if ($ConfigPath -and (Test-Path $ConfigPath)) {
        try {
            $q = [string][char]34
            $raw = [System.IO.File]::ReadAllText($ConfigPath, [System.Text.Encoding]::UTF8).TrimStart([char]0xFEFF)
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
            if ($null -ne $cfg -and $cfg.PSObject.Properties['sessions'] -and $null -ne $cfg.sessions) {
                if ($cfg.sessions.PSObject.Properties['dir'] -and -not [string]::IsNullOrWhiteSpace([string]$cfg.sessions.dir)) {
                    $rawDir = ([string]$cfg.sessions.dir).Trim()
                    if ($rawDir.StartsWith('~/') -or $rawDir.StartsWith('~\')) {
                        $rawDir = Join-Path $env:USERPROFILE $rawDir.Substring(2)
                    }
                    if ([System.IO.Path]::IsPathRooted($rawDir)) {
                        return (Join-Path $rawDir 'index.db')
                    }
                    $patchedDir = Join-Path $LauncherRoot 'billion-context-patched'
                    $configDir = Split-Path -Parent $ConfigPath
                    $candPatched = Join-Path ([System.IO.Path]::GetFullPath((Join-Path $patchedDir $rawDir))) 'index.db'
                    $candConfig = Join-Path ([System.IO.Path]::GetFullPath((Join-Path $configDir $rawDir))) 'index.db'
                    if (Test-Path $candPatched) { return $candPatched }
                    if (Test-Path $candConfig) { return $candConfig }
                    return $candPatched
                }
            }
        } catch {}
    }
    if (-not [string]::IsNullOrWhiteSpace($env:XDG_DATA_HOME)) {
        return (Join-Path $env:XDG_DATA_HOME.Trim() 'billion-context\sessions\index.db')
    }
    return (Join-Path $env:USERPROFILE '.local\share\billion-context\sessions\index.db')
}

function Get-SqliteBundleBytes {
    param([string]$DbPath)
    [int64]$total = 0
    foreach ($p in @($DbPath, "$DbPath-wal", "$DbPath-shm")) {
        if (Test-Path $p) {
            try {
                $item = Get-Item -LiteralPath $p -ErrorAction SilentlyContinue
                if ($null -ne $item) { $total += [int64]$item.Length }
            } catch {}
        }
    }
    return $total
}

function Invoke-OfflineCompactDb {
    param(
        [string]$ConfigPath,
        [string]$LauncherRoot
    )
    $lingering = @(Get-BiliProxyPids)
    if ($lingering.Count -gt 0) {
        Write-Host "[WARN] 检测到仍有残留 billion-context 代理进程 (PID=$($lingering -join ', '))，为保护数据库安全已跳过离线 VACUUM。" -ForegroundColor Yellow
        return $false
    }
    $dbPath = Resolve-BiliSessionsDbPath -ConfigPath $ConfigPath -LauncherRoot $LauncherRoot
    if (-not (Test-Path -LiteralPath $dbPath)) {
        Write-Host "[INFO] 未找到会话数据库 ($dbPath)，跳过离线压缩。" -ForegroundColor Cyan
        return $true
    }
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if ($null -eq $nodeCmd) {
        Write-Host "[ERROR] 离线压缩失败：未找到 node 可执行文件（需要 Node >= 22.13）。" -ForegroundColor Red
        return $false
    }
    $nodeVerRaw = (& $nodeCmd.Source -v 2>$null | Select-Object -First 1)
    $verMatch = [regex]::Match([string]$nodeVerRaw, '^v(\d+)\.(\d+)\.')
    if (-not $verMatch.Success) {
        Write-Host "[ERROR] 离线压缩失败：无法识别 Node 版本 ($nodeVerRaw)，需要 Node >= 22.13。" -ForegroundColor Red
        return $false
    }
    $major = [int]$verMatch.Groups[1].Value
    $minor = [int]$verMatch.Groups[2].Value
    if ($major -lt 22 -or ($major -eq 22 -and $minor -lt 13)) {
        Write-Host "[ERROR] 离线压缩失败：当前 Node 版本为 $nodeVerRaw，需要 Node >= 22.13 以支持原生 node:sqlite。" -ForegroundColor Red
        return $false
    }

    $beforeBytes = Get-SqliteBundleBytes -DbPath $dbPath
    Write-Host "[INFO] 开始离线压缩会话数据库: $dbPath ($beforeBytes bytes)..." -ForegroundColor Cyan
    $compactJs = 'const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]); try { db.exec("PRAGMA busy_timeout = 5000;"); db.exec("PRAGMA wal_checkpoint(TRUNCATE);"); db.exec("VACUUM;"); db.exec("PRAGMA optimize;"); } finally { db.close(); }'
    $compactOutput = @(& $nodeCmd.Source --no-warnings -e $compactJs -- $dbPath 2>&1)
    if ($LASTEXITCODE -ne 0) {
        $errDetail = ($compactOutput | Out-String).Trim()
        Write-Host "[ERROR] 离线 VACUUM 执行失败 (exit=$LASTEXITCODE): $errDetail" -ForegroundColor Red
        return $false
    }
    $afterBytes = Get-SqliteBundleBytes -DbPath $dbPath
    $freedBytes = $beforeBytes - $afterBytes
    $beforeMb = [Math]::Round($beforeBytes / 1048576.0, 2)
    $afterMb = [Math]::Round($afterBytes / 1048576.0, 2)
    $freedMb = [Math]::Round($freedBytes / 1048576.0, 2)
    Write-Host "[OK] 离线数据库压缩完成: $beforeBytes -> $afterBytes bytes (${beforeMb} MiB -> ${afterMb} MiB，释放 $freedBytes bytes / ${freedMb} MiB)。" -ForegroundColor Green
    return $true
}

if ($afterPids.Count -gt 0) {
    Write-Host "[WARN] 仍有残留 billion-context 代理进程未能退出 (PID=$($afterPids -join ', '))，已保留 bili-proxy.pid 以便排查。" -ForegroundColor Yellow
    if ($CompactDb) {
        Write-Host "[WARN] 因代理进程尚未完全退出，已跳过 -CompactDb 离线压缩。" -ForegroundColor Yellow
    }
} elseif ($unverifiedNodePids.Count -gt 0) {
    Write-Host "[ERROR] 代理端口 ($($watchPortArr -join ', ')) 仍被无法读取命令行的 node 进程占用 (PID=$($unverifiedNodePids -join ', '))，已保留 bili-proxy.pid 以便排查。" -ForegroundColor Red
    exit 1
} elseif ($stopped) {
    Write-Host "[OK] billion-context 本地代理已停止。" -ForegroundColor Green
    if ($CompactDb) {
        $compactOk = Invoke-OfflineCompactDb -ConfigPath $ConfigFile -LauncherRoot $LauncherDir
        if (-not $compactOk) { exit 1 }
    }
} else {
    Write-Host "[INFO] 未检测到正在运行的 billion-context 本地代理。" -ForegroundColor Cyan
    if ($CompactDb) {
        $compactOk = Invoke-OfflineCompactDb -ConfigPath $ConfigFile -LauncherRoot $LauncherDir
        if (-not $compactOk) { exit 1 }
    }
}
