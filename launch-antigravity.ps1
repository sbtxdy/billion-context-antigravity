param(
    [switch]$Restart,
    [switch]$ProxyOnly,
    [switch]$RestartProxy,
    [switch]$ReloadConfig,
    [switch]$ForceRestart,
    [int]$IdleWaitTimeoutSec = 60,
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

$script:LauncherMutex = $null
$script:LauncherMutexAcquired = $false

function Get-LauncherMutexName {
    param([int]$TargetPort)
    return "Local\BiliAntigravityLauncher_$TargetPort"
}

function Enter-LauncherMutex {
    param(
        [int]$TargetPort,
        [int]$WaitMs = 0
    )
    $mutexName = Get-LauncherMutexName -TargetPort $TargetPort
    try {
        $mutex = [System.Threading.Mutex]::new($false, $mutexName)
    } catch {
        return $true
    }
    $acquired = $false
    try {
        $acquired = $mutex.WaitOne($WaitMs)
    } catch [System.Threading.AbandonedMutexException] {
        $acquired = $true
    } catch {
        try { $mutex.Dispose() } catch {}
        return $true
    }
    if ($acquired) {
        $script:LauncherMutex = $mutex
        $script:LauncherMutexAcquired = $true
        return $true
    }
    try { $mutex.Dispose() } catch {}
    return $false
}

function Exit-LauncherMutex {
    if ($null -ne $script:LauncherMutex) {
        if ($script:LauncherMutexAcquired) {
            try { $script:LauncherMutex.ReleaseMutex() } catch {}
            $script:LauncherMutexAcquired = $false
        }
        try { $script:LauncherMutex.Dispose() } catch {}
        $script:LauncherMutex = $null
    }
}

function Fail-Exit {
    param([string]$Message)
    if (Get-Command Exit-LauncherMutex -ErrorAction SilentlyContinue) {
        Exit-LauncherMutex
    }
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

$HealthUrl       = "http://${UrlHost}:$Port/__bili/health"
$StatusUrl       = "http://${UrlHost}:$Port/__bili/status"
$ConfigReloadUrl = "http://${UrlHost}:$Port/__bili/config/reload"
$DashboardUrl    = "http://${UrlHost}:$Port/__bili/"
$CloudCodeUrl    = "http://${UrlHost}:$Port/bili/https://daily-cloudcode-pa.googleapis.com"
$AntigravityExe = Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe'

function Invoke-DirectLoopbackRequest {
    param([hashtable]$Options)
    $request = [System.Net.HttpWebRequest]::Create([uri]$Options.Uri)
    $request.Proxy = $null
    $request.AllowAutoRedirect = $false
    $request.KeepAlive = $false
    $request.ServicePoint.Expect100Continue = $false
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
        $respStream = $response.GetResponseStream()
        $content = ''
        if ($null -ne $respStream -and $respStream.CanRead) {
            $reader = [IO.StreamReader]::new($respStream, [Text.Encoding]::UTF8)
            try { $content = $reader.ReadToEnd() } finally { $reader.Dispose() }
        }
        return [PSCustomObject]@{ StatusCode = [int]$response.StatusCode; Content = $content }
    } finally { $response.Dispose() }
}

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
            $resp = Invoke-WebRequest @iwrParams
        } else {
            $resp = Invoke-DirectLoopbackRequest $iwrParams
        }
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
            $resp = Invoke-WebRequest @iwrParams
        } else {
            $resp = Invoke-DirectLoopbackRequest $iwrParams
        }
        if ($resp.StatusCode -ne 200) { return $null }
        if ($resp.Content) {
            try { return ($resp.Content | ConvertFrom-Json) } catch {}
        }
        return [PSCustomObject]@{ ok = $true }
    } catch {
        return $null
    }
}

function Get-ProxyStatus {
    try {
        $iwrParams = @{
            Uri             = $StatusUrl
            UseBasicParsing = $true
            TimeoutSec      = 2
            ErrorAction     = 'Stop'
        }
        if ($PSVersionTable.PSVersion.Major -ge 6) {
            $iwrParams.NoProxy = $true
            $resp = Invoke-WebRequest @iwrParams
        } else {
            $resp = Invoke-DirectLoopbackRequest $iwrParams
        }
        if ($resp.StatusCode -ne 200) { return $null }
        if ($resp.Content) {
            try { return ($resp.Content | ConvertFrom-Json) } catch {}
        }
    } catch {}
    return $null
}

function Wait-ProxyIdle {
    param(
        [int]$TimeoutSec = 60,
        [int]$PollIntervalMs = 500
    )
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    $timeoutMs = [Math]::Max(0, $TimeoutSec) * 1000
    $lastInFlight = $null
    do {
        $status = Get-ProxyStatus
        if ($status -is [PSCustomObject] -or $status -is [System.Collections.IDictionary]) {
            $hasCount = if ($status -is [System.Collections.IDictionary]) { $status.Contains('inFlight') } else { $null -ne $status.PSObject.Properties['inFlight'] }
            if (-not $hasCount) {
                return [PSCustomObject]@{ Idle = $true; InFlight = 0; Unknown = $true; WaitedMs = $watch.ElapsedMilliseconds }
            }
            $count = 0
            if ([int]::TryParse([string]$status.inFlight, [ref]$count) -and $count -ge 0) {
                $lastInFlight = $count
                if ($count -eq 0) {
                    return [PSCustomObject]@{ Idle = $true; InFlight = 0; Unknown = $false; WaitedMs = $watch.ElapsedMilliseconds }
                }
            }
        }
        $remaining = $timeoutMs - $watch.ElapsedMilliseconds
        if ($remaining -le 0) { break }
        Start-Sleep -Milliseconds ([Math]::Min([long]$PollIntervalMs, $remaining))
    } while ($watch.ElapsedMilliseconds -lt $timeoutMs)
    return [PSCustomObject]@{ Idle = $false; InFlight = $lastInFlight; Unknown = ($null -eq $lastInFlight); WaitedMs = $watch.ElapsedMilliseconds }
}

function Invoke-ProxyConfigReload {
    try {
        $iwrParams = @{
            Uri             = $ConfigReloadUrl
            Method          = 'Post'
            ContentType     = 'application/json'
            Body            = '{}'
            UseBasicParsing = $true
            TimeoutSec      = 5
            ErrorAction     = 'Stop'
        }
        if ($PSVersionTable.PSVersion.Major -ge 6) {
            $iwrParams.NoProxy = $true
            $resp = Invoke-WebRequest @iwrParams
        } else {
            $resp = Invoke-DirectLoopbackRequest $iwrParams
        }
        $obj = $null
        if ($resp.Content) {
            try { $obj = $resp.Content | ConvertFrom-Json } catch {}
        }
        $ok = ($null -ne $obj -and $obj.PSObject.Properties['ok'] -and $obj.ok -eq $true)
        $restartReq = ($null -ne $obj -and $obj.PSObject.Properties['configRestartRequired'] -and $obj.configRestartRequired -eq $true)
        $count = if ($null -ne $obj -and $obj.PSObject.Properties['count']) { $obj.count } else { $null }
        $errMsg = if ($null -ne $obj -and $obj.PSObject.Properties['error'] -and $obj.error) { [string]$obj.error } elseif (-not $ok) { "HTTP $($resp.StatusCode)" } else { $null }
        return [PSCustomObject]@{
            Ok                    = $ok
            ConfigRestartRequired = $restartReq
            Count                 = $count
            Error                 = $errMsg
        }
    } catch {
        $rawDetail = $null
        if ($_.ErrorDetails -and $_.ErrorDetails.Message) {
            $rawDetail = [string]$_.ErrorDetails.Message
        } elseif ($_.Exception -and $_.Exception.PSObject.Properties['Response'] -and $null -ne $_.Exception.Response) {
            try {
                $stream = $_.Exception.Response.GetResponseStream()
                if ($null -ne $stream) {
                    $reader = [System.IO.StreamReader]::new($stream, [System.Text.Encoding]::UTF8)
                    try { $rawDetail = $reader.ReadToEnd() } finally { $reader.Dispose() }
                }
            } catch {}
        }
        $errText = if ($rawDetail) { $rawDetail } elseif ($_.Exception) { $_.Exception.Message } else { [string]$_ }
        if ($rawDetail) {
            try {
                $errObj = $rawDetail | ConvertFrom-Json
                if ($errObj -and $errObj.PSObject.Properties['error'] -and $errObj.error) {
                    $errText = [string]$errObj.error
                }
            } catch {}
        }
        return [PSCustomObject]@{
            Ok                    = $false
            ConfigRestartRequired = $false
            Count                 = $null
            Error                 = $errText
        }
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

function Get-PortListenerNodeProcess {
    $netTcpFn = Get-Item -Path 'Function:\Get-NetTCPConnection' -ErrorAction SilentlyContinue
    $useFastNet = (-not ($null -ne $netTcpFn -and [string]::IsNullOrEmpty($netTcpFn.ModuleName))) -and ($null -ne (Get-Command Get-LoopbackPortListeners -ErrorAction SilentlyContinue))
    $listeners = [System.Collections.Generic.List[object]]::new()
    if ($useFastNet) {
        foreach ($c in @(Get-LoopbackPortListeners -ListenPort $Port)) {
            if ($null -ne $c) { $listeners.Add($c) }
        }
    } else {
        foreach ($addr in @('127.0.0.1', '::1')) {
            try {
                foreach ($c in @(Get-NetTCPConnection -LocalAddress $addr -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) {
                    if ($null -ne $c) { $listeners.Add($c) }
                }
            } catch {}
        }
    }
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
    $netTcpFn = Get-Item -Path 'Function:\Get-NetTCPConnection' -ErrorAction SilentlyContinue
    $useFastNet = (-not ($null -ne $netTcpFn -and [string]::IsNullOrEmpty($netTcpFn.ModuleName))) -and ($null -ne (Get-Command Get-LoopbackPortListeners -ErrorAction SilentlyContinue))
    $listeners = [System.Collections.Generic.List[object]]::new()
    if ($useFastNet) {
        foreach ($c in @(Get-LoopbackPortListeners -ListenPort $Port)) {
            if ($null -ne $c) { $listeners.Add($c) }
        }
    } else {
        foreach ($addr in @('127.0.0.1', '::1')) {
            try {
                foreach ($c in @(Get-NetTCPConnection -LocalAddress $addr -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) {
                    if ($null -ne $c) { $listeners.Add($c) }
                }
            } catch {}
        }
    }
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

function Test-ShouldLaunchDetached {
    if ($env:BILI_FORCE_DETACHED_LAUNCH -eq '1') { return $true }
    if ($env:BILI_FORCE_DETACHED_LAUNCH -eq '0') { return $false }
    try {
        if (-not ('BiliJobProbe' -as [type])) {
            Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class BiliJobProbe {
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool IsProcessInJob(IntPtr ProcessHandle, IntPtr JobHandle, out bool Result);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength, out uint lpReturnLength);
    [DllImport("kernel32.dll")]
    public static extern IntPtr GetCurrentProcess();
    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct IO_COUNTERS { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }
    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }
    public static int QueryJobFlags() {
        bool inJob = false;
        if (!IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inJob) || !inJob) return -2;
        int sz = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        IntPtr ptr = Marshal.AllocHGlobal(sz);
        try {
            uint ret = 0;
            if (!QueryInformationJobObject(IntPtr.Zero, 9, ptr, (uint)sz, out ret)) return -1;
            var info = (JOBOBJECT_EXTENDED_LIMIT_INFORMATION)Marshal.PtrToStructure(ptr, typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            return unchecked((int)info.BasicLimitInformation.LimitFlags);
        } finally {
            Marshal.FreeHGlobal(ptr);
        }
    }
}
'@ -ErrorAction Stop
        }
        $flags = [BiliJobProbe]::QueryJobFlags()
        if ($flags -eq -2) { return $false }
        if ($flags -eq -1) { return $true }
        return (($flags -band 0x1000) -eq 0)
    } catch {
        return $false
    }
}

function Start-DetachedNodeProxy {
    param(
        [string]$NodeExe,
        [string[]]$NodeArgs,
        [string]$WorkingDirectory,
        [string]$StderrFile,
        [string]$TempDir,
        [int]$ProxyPort
    )

    $tok = [guid]::NewGuid().ToString('N').Substring(0, 8)
    $specFile   = Join-Path $TempDir "bili-launch-spec-$ProxyPort-$PID-$tok.json"
    $resultFile = Join-Path $TempDir "bili-launch-res-$ProxyPort-$PID-$tok.json"
    $exitFile   = Join-Path $TempDir "bili-launch-exit-$ProxyPort-$PID-$tok.json"
    $ackFile    = Join-Path $TempDir "bili-launch-ack-$ProxyPort-$PID-$tok.flag"
    $utf8NoBom  = [System.Text.UTF8Encoding]::new($false)

    try {
        $envList = [System.Collections.Generic.List[string]]::new()
        foreach ($entry in [System.Environment]::GetEnvironmentVariables().GetEnumerator()) {
            $k = [string]$entry.Key
            if (-not $k -or $k -ieq 'ACP_AUTO_UPDATE' -or $k -ieq 'BILI_AUTO_UPDATE') {
                continue
            }
            $envList.Add("$k=$($entry.Value)")
        }
        $envList.Add('ACP_AUTO_UPDATE=0')
        $envList.Add('BILI_AUTO_UPDATE=0')

        $specObj = [ordered]@{
            nodeExe    = $NodeExe
            args       = @($NodeArgs)
            cwd        = $WorkingDirectory
            stderrFile = $StderrFile
            resultFile = $resultFile
            exitFile   = $exitFile
            ackFile    = $ackFile
        }
        $specJson = $specObj | ConvertTo-Json -Depth 4 -Compress
        [System.IO.File]::WriteAllText($specFile, $specJson, $utf8NoBom)
        $specB64 = [Convert]::ToBase64String($utf8NoBom.GetBytes($specFile))

        $brokerJs = "const fs=require('fs'),cp=require('child_process');const sp=Buffer.from(process.argv[1],'base64').toString('utf8');const s=JSON.parse(fs.readFileSync(sp,'utf8'));try{fs.unlinkSync(sp)}catch{};const wr=(p,o)=>{const t=p+'.tmp';fs.writeFileSync(t,JSON.stringify(o));fs.renameSync(t,p)};let fd;try{fd=fs.openSync(s.stderrFile,'w');const c=cp.spawn(s.nodeExe,s.args,{cwd:s.cwd,env:process.env,detached:true,windowsHide:true,stdio:['ignore','ignore',fd]});try{fs.closeSync(fd)}catch{};let done=false;c.once('error',e=>{done=true;wr(s.resultFile,{error:String(e)})});c.once('exit',ec=>{done=true;try{wr(s.exitFile,{pid:c.pid,exitCode:ec})}catch{}});if(c.pid){wr(s.resultFile,{pid:c.pid});const dl=Date.now()+2500;const iv=setInterval(()=>{if(done||fs.existsSync(s.ackFile)||Date.now()>=dl){clearInterval(iv);try{c.unref()}catch{};process.exit(0)}},20)}}catch(e){try{if(fd!==undefined)fs.closeSync(fd)}catch{};wr(s.resultFile,{error:String(e)});process.exit(1)}"

        $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{
            ShowWindow           = [uint16]0
            EnvironmentVariables = [string[]]$envList.ToArray()
        } -ErrorAction Stop

        $cimRes = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
            CommandLine               = "`"$NodeExe`" -e `"$brokerJs`" $specB64"
            CurrentDirectory          = $TempDir
            ProcessStartupInformation = $startup
        } -ErrorAction Stop

        if ($null -eq $cimRes -or [int]$cimRes.ReturnValue -ne 0) {
            return $null
        }
        $brokerPid = [int]$cimRes.ProcessId

        $resObj = $null
        $resWatch = [System.Diagnostics.Stopwatch]::StartNew()
        while ($resWatch.ElapsedMilliseconds -lt 5000) {
            if (Test-Path $resultFile) {
                try {
                    $rawRes = [System.IO.File]::ReadAllText($resultFile, $utf8NoBom)
                    if ($rawRes) {
                        $resObj = $rawRes | ConvertFrom-Json
                        break
                    }
                } catch {}
            }
            [System.Threading.Thread]::Sleep(25)
        }
        $resWatch.Stop()

        if ($null -eq $resObj -or ($resObj.PSObject.Properties['error'] -and $resObj.error)) {
            return $null
        }
        $childPid = 0
        if (-not $resObj.PSObject.Properties['pid'] -or -not [int]::TryParse([string]$resObj.pid, [ref]$childPid) -or $childPid -le 0) {
            return $null
        }

        $proc = $null
        $earlyExitCode = $null
        $handlePinned = $false
        try {
            $candidateProc = Get-Process -Id $childPid -ErrorAction SilentlyContinue
            if ($candidateProc) {
                $null = $candidateProc.Handle
                if (-not $candidateProc.HasExited) {
                    $proc = $candidateProc
                    $handlePinned = $true
                } else {
                    try {
                        if ($null -ne $candidateProc.ExitCode) {
                            $earlyExitCode = $candidateProc.ExitCode
                        }
                    } catch {}
                }
            }
        } catch {
            $proc = $null
        }

        if ($handlePinned) {
            try { [System.IO.File]::WriteAllText($ackFile, "1", $utf8NoBom) } catch {}
            if ($brokerPid -gt 0) {
                $brokerWatch = [System.Diagnostics.Stopwatch]::StartNew()
                while ($brokerWatch.ElapsedMilliseconds -lt 300) {
                    if (-not (Get-Process -Id $brokerPid -ErrorAction SilentlyContinue)) { break }
                    [System.Threading.Thread]::Sleep(20)
                }
                $brokerWatch.Stop()
            }
            return [PSCustomObject]@{
                Proc        = $proc
                Pid         = $childPid
                ExitedEarly = $false
                ExitCode    = $null
            }
        }

        if ($null -eq $earlyExitCode) {
            $exitWatch = [System.Diagnostics.Stopwatch]::StartNew()
            while ($exitWatch.ElapsedMilliseconds -lt 1000) {
                if (Test-Path $exitFile) {
                    try {
                        $rawExit = [System.IO.File]::ReadAllText($exitFile, $utf8NoBom)
                        if ($rawExit) {
                            $exitObj = $rawExit | ConvertFrom-Json
                            if ($exitObj -and $exitObj.PSObject.Properties['exitCode']) {
                                $earlyExitCode = $exitObj.exitCode
                            }
                            break
                        }
                    } catch {}
                }
                [System.Threading.Thread]::Sleep(25)
            }
            $exitWatch.Stop()
        }
        try { [System.IO.File]::WriteAllText($ackFile, "1", $utf8NoBom) } catch {}
        return [PSCustomObject]@{
            Proc        = $null
            Pid         = $childPid
            ExitedEarly = $true
            ExitCode    = $earlyExitCode
        }
    } catch {
        return $null
    } finally {
        foreach ($tmp in @($specFile, $resultFile, $exitFile, $ackFile, "$resultFile.tmp", "$exitFile.tmp")) {
            if ($tmp -and (Test-Path $tmp)) {
                Remove-Item $tmp -Force -ErrorAction SilentlyContinue
            }
        }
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

    $nodeCmd = Get-Command 'node' -ErrorAction SilentlyContinue | Select-Object -First 1
    $nodeExe = if ($nodeCmd -and $nodeCmd.Source) { $nodeCmd.Source } else { 'node' }
    $nodeArgs = @($EntryJs, 'start', '--port', "$Port", '--config', $ConfigFile, '--no-auto-update')

    $prevAcpAutoUpdate = $env:ACP_AUTO_UPDATE
    $prevBiliAutoUpdate = $env:BILI_AUTO_UPDATE
    $proc = $null
    $earlyDetachedExit = $null
    try {
        $env:ACP_AUTO_UPDATE = '0'
        $env:BILI_AUTO_UPDATE = '0'
        if (Test-ShouldLaunchDetached) {
            $detached = Start-DetachedNodeProxy `
                -NodeExe $nodeExe `
                -NodeArgs $nodeArgs `
                -WorkingDirectory $RepoDir `
                -StderrFile $startupErrFile `
                -TempDir $tempDir `
                -ProxyPort $Port
            if ($null -ne $detached) {
                if ($detached.ExitedEarly) {
                    $earlyDetachedExit = $detached
                } elseif ($null -ne $detached.Proc) {
                    $proc = $detached.Proc
                }
            }
            if ($null -eq $proc -and $null -eq $earlyDetachedExit) {
                Write-Host "[WARN] 脱管启动代理失败，回退至普通 Start-Process 启动。" -ForegroundColor Yellow
            }
        }
        if ($null -eq $proc -and $null -eq $earlyDetachedExit) {
            $proc = Start-Process -FilePath 'node' `
                -ArgumentList "`"$EntryJs`" start --port $Port --config `"$ConfigFile`" --no-auto-update" `
                -WorkingDirectory $RepoDir `
                -WindowStyle Hidden `
                -RedirectStandardError $startupErrFile `
                -PassThru
        }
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

    if ($null -ne $earlyDetachedExit) {
        $errSnippet = Read-StartupErrorTail -Path $startupErrFile
        Remove-Item $startupErrFile -Force -ErrorAction SilentlyContinue
        if (Test-Path $PidFile) {
            Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
        }
        $msg = "代理进程提前退出 (ExitCode=$($earlyDetachedExit.ExitCode))，请检查日志: $LauncherDir\bili.log"
        if ($errSnippet) {
            $msg += "`n早期错误输出:`n$errSnippet"
        }
        Fail-Exit $msg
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
            $exitCode = $null
            try { $exitCode = $proc.ExitCode } catch {}
            $errSnippet = Read-StartupErrorTail -Path $startupErrFile
            Remove-Item $startupErrFile -Force -ErrorAction SilentlyContinue
            if (Test-Path $PidFile) {
                Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
            }
            $msg = "代理进程提前退出 (ExitCode=$exitCode)，请检查日志: $LauncherDir\bili.log"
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

if (-not (Enter-LauncherMutex -TargetPort $Port)) {
    $busyMsg = "检测到另一个 Antigravity 压缩代理启动器正在运行 (端口 $Port)，请稍候或先处理已有提示窗口，无需重复启动。"
    Write-Host "[WARN] $busyMsg" -ForegroundColor Yellow
    if ($Gui) {
        $null = Show-GuiMessage -Message $busyMsg -Buttons 0
        exit 0
    }
    exit 2
}

try {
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
                $onlyConfigStale = ($staleReasons.Count -eq 1 -and $staleReasons[0] -eq 'bili-antigravity.json')
                Write-Host "[WARN] 检测到 $($staleReasons -join '、') 已更新，但 Antigravity 仍在运行且未重启，当前代理保持运行。" -ForegroundColor Yellow
                if ($onlyConfigStale) {
                    Write-Host "       仅修改配置可执行 .\launch-antigravity.ps1 -ProxyOnly -ReloadConfig 零中断热重载；如需重启代理请加 -RestartProxy。" -ForegroundColor Yellow
                } else {
                    Write-Host "       下次带 -RestartProxy 参数运行，或重启 Antigravity 后即可生效。" -ForegroundColor Yellow
                }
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

# 2. Start, reuse, hot-reload, or cleanly restart patched bili proxy (staleness check + anti-split-brain)
$healthInfo = Get-ProxyHealth
if ($null -ne $healthInfo) {
    if ($ReloadConfig) {
        $reloadRes = Invoke-ProxyConfigReload
        if (-not $reloadRes.Ok) {
            Fail-Exit "配置热重载失败: $($reloadRes.Error)"
        }
        if ($reloadRes.ConfigRestartRequired) {
            if ($RestartProxy) {
                Write-Host "[INFO] 配置已重载，检测到需重启生效的字段变更，将继续执行代理重启..." -ForegroundColor Cyan
            } else {
                Write-Host "[WARN] 配置已重载，但检测到需重启代理才能生效的字段变更 (configRestartRequired=true)；请执行 .\launch-antigravity.ps1 -ProxyOnly -RestartProxy。" -ForegroundColor Yellow
            }
        } else {
            Write-Host "[OK] 配置已零中断热重载完成（无需重启代理）。" -ForegroundColor Green
            $refreshedHealth = Get-ProxyHealth
            if ($null -ne $refreshedHealth) {
                $healthInfo = $refreshedHealth
            }
        }
        if ($ProxyOnly -and -not $RestartProxy) {
            Write-Host "[DONE] 配置热重载完成。" -ForegroundColor Green
            exit 0
        }
    }

    $proxyStale = $false
    $staleReasons = @()
    if (-not $RestartProxy) {
        $staleReasons = @(Get-ProxyStaleReasons -ProxyProcess (Get-ActiveProxyProcess) -Health $healthInfo)
        $proxyStale = ($staleReasons.Count -gt 0)
    }

    $shouldRestartProxy = $RestartProxy.IsPresent -or ($proxyStale -and ((-not $agyRunning) -or $userApprovedAgyRestart))
    if ($shouldRestartProxy) {
        if (-not $ForceRestart) {
            $idleRes = Wait-ProxyIdle -TimeoutSec $IdleWaitTimeoutSec
            if (-not $idleRes.Idle) {
                if ($idleRes.Unknown) { Fail-Exit "等待代理状态超时，无法确认空闲，已取消重启。" }
                Fail-Exit "等待活跃请求空闲超时 (${IdleWaitTimeoutSec}s，仍有 $($idleRes.InFlight) 个在途请求)，已取消重启以保护当前会话；请稍后重试或加 -ForceRestart 强制重启。"
            }
        } else {
            Write-Host "[WARN] 已指定 -ForceRestart，跳过活跃请求空闲等待，直接进入代理重启..." -ForegroundColor Yellow
        }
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
            $onlyConfigStale = ($staleReasons.Count -eq 1 -and $staleReasons[0] -eq 'bili-antigravity.json')
            Write-Host "[WARN] 检测到 $($staleReasons -join '、') 已更新，但当前仍有 Antigravity 在运行，未强杀正在服役的代理。" -ForegroundColor Yellow
            if ($onlyConfigStale) {
                Write-Host "       仅修改配置可执行 .\launch-antigravity.ps1 -ProxyOnly -ReloadConfig 零中断热重载；如需重启代理请加 -RestartProxy。" -ForegroundColor Yellow
            } else {
                Write-Host "       下次带 -RestartProxy 参数运行，或重启 Antigravity 后即可生效。" -ForegroundColor Yellow
            }
        }
    }
} else {
    if ($ReloadConfig) {
        Write-Host "[INFO] 未检测到运行中的本地代理，将直接按最新配置启动代理..." -ForegroundColor Cyan
    }
    if (Test-HasResidualProxy) {
        Write-Host "[WARN] 检测到残留或异常的 billion-context 代理进程，先执行清理以防 split-brain..." -ForegroundColor Yellow
        if ($RestartProxy -and -not $ForceRestart) {
            $idleRes = Wait-ProxyIdle -TimeoutSec $IdleWaitTimeoutSec
            if (-not $idleRes.Idle) { Fail-Exit "检测到代理进程仍在运行，无法确认空闲，已取消重启。" }
        }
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
} finally {
    Exit-LauncherMutex
}
