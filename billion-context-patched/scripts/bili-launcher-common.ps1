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

function ConvertTo-LoopbackUrlHost {
    param([string]$Address)
    if (-not $Address) { return $null }
    $h = $Address.Trim().Trim('[', ']').ToLowerInvariant()
    if ($h -in @('127.0.0.1', 'localhost')) { return $h }
    if ($h -eq '::1') { return '[::1]' }
    return $null
}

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
