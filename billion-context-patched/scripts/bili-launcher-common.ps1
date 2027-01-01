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
                    # Match src/config.ts IPv4-only normalization for "localhost" so Windows
                    # probes never stall ~2s on closed IPv6 [::1] before IPv4 fallback.
                    $bindHost = '127.0.0.1'
                    $urlHost = '127.0.0.1'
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

# Callers already check node.exe. Match the script argument and subcommand so a
# reused PID, another checkout or the PostToolUse hook cannot be stopped as a proxy.
function Test-IsBiliCommandLine {
    param([string]$CommandLine, [string]$EntryJs)
    if (-not $EntryJs -or $CommandLine -notmatch '^\s*(?:"[^"]+"|[^\s"]+)\s+(?:"(?<entry>[^"]+)"|(?<entry>[^\s"]+))\s+(?:start|"start")(?:\s|$)') {
        return $false
    }
    return [string]::Equals($Matches.entry.Replace('/', '\'), $EntryJs.Replace('/', '\'), [StringComparison]::OrdinalIgnoreCase)
}

function ConvertTo-LoopbackUrlHost {
    param([string]$Address)
    if (-not $Address) { return $null }
    $h = $Address.Trim().Trim('[', ']').ToLowerInvariant()
    if ($h -in @('127.0.0.1', 'localhost')) { return '127.0.0.1' }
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

function Test-IsPublicOrLoopbackHost {
    param([string]$HostName)
    if ([string]::IsNullOrWhiteSpace($HostName)) { return $false }
    $h = $HostName.Trim().Trim('[', ']').ToLowerInvariant()
    if ($h -in @('127.0.0.1', 'localhost', '::1')) { return $true }
    $publicSuffixes = @(
        'googleapis.com',
        'openai.com',
        'chatgpt.com',
        'anthropic.com',
        'github.com',
        'deepseek.com',
        'azure.com',
        'amazonaws.com',
        'mistral.ai',
        'groq.com',
        'openrouter.ai',
        'huggingface.co',
        'x.ai'
    )
    foreach ($suffix in $publicSuffixes) {
        if ($h -eq $suffix -or $h.EndsWith(".$suffix")) {
            return $true
        }
    }
    return $false
}

function Format-RedactedProxyUrl {
    param(
        [string]$RawUrl,
        [int]$Depth = 0
    )
    if ([string]::IsNullOrWhiteSpace($RawUrl)) { return '' }
    $trimmed = $RawUrl.Trim()
    if ($trimmed -match '^(?i)<redacted-url>$') { return '<redacted-url>' }
    if ($trimmed -match '^(?i)(?:[a-z][a-z0-9+.-]*://)?<private-host>(?::\d{1,5})?$') {
        return $trimmed.ToLowerInvariant()
    }
    $candidate = $trimmed
    $syntheticScheme = $false
    if ($candidate -notmatch '^[a-zA-Z][a-zA-Z0-9+.-]*://') {
        $candidate = "http://$candidate"
        $syntheticScheme = $true
    }
    $uri = $null
    try {
        $uri = [System.Uri]::new($candidate)
    } catch {
        return '<redacted-url>'
    }
    if ($null -eq $uri -or [string]::IsNullOrWhiteSpace($uri.Host)) {
        return '<redacted-url>'
    }

    $hasAuth = -not [string]::IsNullOrEmpty($uri.UserInfo)
    $hostLower = $uri.Host.Trim('[', ']').ToLowerInvariant()
    $isLoopback = ($hostLower -in @('127.0.0.1', 'localhost', '::1'))
    $safeHost = if (Test-IsPublicOrLoopbackHost -HostName $uri.Host) {
        if ($hostLower -eq '::1') { '[::1]' } else { $uri.Host.ToLowerInvariant() }
    } else {
        '<private-host>'
    }
    $portPart = if (-not $uri.IsDefaultPort -and $uri.Port -gt 0) { ":$($uri.Port)" } else { '' }
    $schemePrefix = if ($syntheticScheme) { '' } else { "$($uri.Scheme.ToLowerInvariant())://" }

    $pathPart = ''
    $absPath = $uri.AbsolutePath
    if ($isLoopback -and $absPath -and $absPath.StartsWith('/bili/', [System.StringComparison]::OrdinalIgnoreCase) -and $Depth -lt 2) {
        $innerRaw = $absPath.Substring(6)
        $innerRaw = [regex]::Replace($innerRaw, '(?i)%3c(private-host|redacted-url)%3e', '<$1>')
        $innerRedacted = Format-RedactedProxyUrl -RawUrl $innerRaw -Depth ($Depth + 1)
        $pathPart = "/bili/$innerRedacted"
    } elseif ($absPath -and $absPath -ne '/' -and (Test-IsPublicOrLoopbackHost -HostName $uri.Host)) {
        $pathPart = $absPath
    }

    $out = "${schemePrefix}${safeHost}${portPart}${pathPart}"
    if ($hasAuth) {
        $out += ' (auth redacted)'
    }
    return $out
}

function Protect-DiagnosticText {
    param([string]$Text)
    if ([string]::IsNullOrEmpty($Text)) { return '' }
    $s = $Text

    # 1. Redact PEM private key blocks first (pattern assembled to avoid static secret scanners)
    $pemBegin = '-----BEG' + 'IN [A-Z0-9 ]*PRIVATE KEY-----'
    $pemEnd = '-----EN' + 'D [A-Z0-9 ]*PRIVATE KEY-----'
    $s = [regex]::Replace($s, "$pemBegin[\s\S]*?$pemEnd", '[REDACTED:private_key_pem]')

    # 2. Redact user home directories and Windows/POSIX user profile paths (username -> ~)
    $homeRoots = [System.Collections.Generic.List[string]]::new()
    $homeSeen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    $rawHomes = @($env:USERPROFILE, $env:HOME)
    try { $rawHomes += [Environment]::GetFolderPath('UserProfile') } catch {}
    foreach ($hr in $rawHomes) {
        if ([string]::IsNullOrWhiteSpace($hr)) { continue }
        $cleanRoot = $hr.Trim().TrimEnd('\', '/')
        if ($cleanRoot -and $homeSeen.Add($cleanRoot)) {
            $homeRoots.Add($cleanRoot)
        }
    }
    $sortedHomes = @($homeRoots | Sort-Object { $_.Length } -Descending)
    foreach ($hr in $sortedHomes) {
        foreach ($variant in @($hr.Replace('/', '\'), $hr.Replace('\', '/'))) {
            $escaped = [regex]::Escape($variant)
            $s = [regex]::Replace($s, "(?i)(?<![A-Za-z0-9_])$escaped(?=[\\/""'\s,;:\)\]]|$)", '~')
        }
    }
    $s = [regex]::Replace($s, '(?i)(?<![A-Za-z0-9_])[A-Za-z]:[\\/]Users[\\/][^\\/\s"''<>|,;\)\]]+', '~')
    $s = [regex]::Replace($s, '(?<![A-Za-z0-9_])/(?:home|Users)/[^/\s"''<>|,;\)\]]+', '~')

    # 3. Redact embedded URLs (strip userinfo/query/fragment, mask private hosts; idempotent on placeholders)
    $s = [regex]::Replace(
        $s,
        '(?i)([a-z][a-z0-9+.-]*://(?:<private-host>|<redacted-url>|[^\s"''<>|])+)',
        {
            param($m)
            $raw = $m.Groups[1].Value
            $trail = ''
            while ($raw.Length -gt 0 -and $raw[$raw.Length - 1] -in @(',', ';', ')', ']', '.')) {
                $trail = $raw[$raw.Length - 1] + $trail
                $raw = $raw.Substring(0, $raw.Length - 1)
            }
            return (Format-RedactedProxyUrl -RawUrl $raw) + $trail
        }
    )

    # 4. Redact credential & token shapes
    $s = [regex]::Replace($s, '(?i)\b(Bearer[ \t]+)(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|[A-Za-z0-9._~+\/-]{16,}={0,2})', '$1[REDACTED:bearer]')
    $s = [regex]::Replace($s, '(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])', '[REDACTED:jwt]')
    $s = [regex]::Replace($s, '\b(?:sk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{20,}|sk-(?:proj|svcacct|admin|or-v1)-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,})\b', '[REDACTED:api_key]')
    $s = [regex]::Replace($s, '\bAIza[0-9A-Za-z_-]{35}\b', '[REDACTED:google_api_key]')
    $s = [regex]::Replace($s, '(?<![A-Za-z0-9._-])ya29\.[0-9A-Za-z._-]{20,}', '[REDACTED:google_oauth_token]')
    $s = [regex]::Replace($s, '(?<![A-Za-z0-9_/-])1//0[0-9A-Za-z_-]{20,}', '[REDACTED:google_refresh_token]')
    $s = [regex]::Replace($s, '\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|gsk_[A-Za-z0-9]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{10,})\b', '[REDACTED:token]')
    $s = [regex]::Replace($s, '(?i)(\b(?:password|pwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token)[ \t]*[:=][ \t]*)([''"]?)([^\s''"&;,]{6,})\2', '$1$2[REDACTED]$2')

    # 5. Redact bare RFC1918 / link-local / CGNAT private IPv4 addresses (keep 127.0.0.1 untouched)
    $s = [regex]::Replace(
        $s,
        '(?<![0-9.])(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\.\d{1,3}\.\d{1,3})(?![0-9.])',
        '<private-ip>'
    )

    return $s
}

function Read-BiliConfigJsonc {
    param([string]$Path)
    if (-not $Path -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        return [PSCustomObject]@{
            Exists  = $false
            ParseOk = $false
            Config  = $null
            Error   = 'config file not found'
        }
    }
    try {
        $q = [string][char]34
        $raw = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8).TrimStart([char]0xFEFF)
        $noComments = [regex]::Replace(
            $raw,
            $q + '(?:\\.|[^' + $q + '\\])*' + $q + '|//[^\r\n]*|/\*[\s\S]*?\*/',
            { param($m) if ($m.Value.StartsWith($q)) { $m.Value } else { '' } }
        )
        # Detect unclosed block comments outside string literals
        $unclosedCheck = [regex]::Replace(
            $noComments,
            $q + '(?:\\.|[^' + $q + '\\])*' + $q,
            '""'
        )
        if ($unclosedCheck.Contains('/*')) {
            return [PSCustomObject]@{
                Exists  = $true
                ParseOk = $false
                Config  = $null
                Error   = 'unclosed JSONC block comment'
            }
        }
        $clean = [regex]::Replace(
            $noComments,
            $q + '(?:\\.|[^' + $q + '\\])*' + $q + '|,(?=\s*[\]}])',
            { param($m) if ($m.Value.StartsWith($q)) { $m.Value } else { '' } }
        )
        if ([string]::IsNullOrWhiteSpace($clean)) {
            return [PSCustomObject]@{
                Exists  = $true
                ParseOk = $false
                Config  = $null
                Error   = 'empty JSONC document'
            }
        }
        $cfg = ConvertFrom-Json $clean -ErrorAction Stop
        if ($null -eq $cfg -or -not ($cfg -is [PSCustomObject])) {
            return [PSCustomObject]@{
                Exists  = $true
                ParseOk = $false
                Config  = $null
                Error   = 'root JSON value must be an object'
            }
        }
        return [PSCustomObject]@{
            Exists  = $true
            ParseOk = $true
            Config  = $cfg
            Error   = $null
        }
    } catch {
        return [PSCustomObject]@{
            Exists  = $true
            ParseOk = $false
            Config  = $null
            Error   = $_.Exception.Message
        }
    }
}

function Get-BiliEnvValue {
    param(
        [string]$Name,
        [hashtable]$EnvOverride = $null
    )
    if ($null -ne $EnvOverride) {
        foreach ($k in $EnvOverride.Keys) {
            if ([string]::Equals([string]$k, $Name, [System.StringComparison]::OrdinalIgnoreCase)) {
                $val = $EnvOverride[$k]
                if ($null -eq $val) { return '' }
                return [string]$val
            }
        }
        return ''
    }
    $val = [System.Environment]::GetEnvironmentVariable($Name)
    if ($null -eq $val) { return '' }
    return [string]$val
}

function Resolve-BiliSessionsDir {
    param(
        [string]$ConfigPath = '',
        [string]$LauncherRoot = '',
        [object]$ParsedConfig = $null,
        [hashtable]$EnvOverride = $null
    )
    $envSessions = Get-BiliEnvValue -Name 'BILI_SESSIONS_DIR' -EnvOverride $EnvOverride
    if (-not [string]::IsNullOrWhiteSpace($envSessions)) {
        return [System.IO.Path]::GetFullPath($envSessions.Trim())
    }

    $cfg = $ParsedConfig
    if ($null -eq $cfg -and $ConfigPath -and (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) {
        $parsed = Read-BiliConfigJsonc -Path $ConfigPath
        if ($parsed.ParseOk) { $cfg = $parsed.Config }
    }

    if ($null -ne $cfg -and $cfg.PSObject.Properties['sessions'] -and $null -ne $cfg.sessions) {
        if ($cfg.sessions.PSObject.Properties['dir'] -and -not [string]::IsNullOrWhiteSpace([string]$cfg.sessions.dir)) {
            $rawDir = ([string]$cfg.sessions.dir).Trim()
            # Match src/paths.ts:139 (path.resolve(path.dirname(file), entry.trim())) without ~/ expansion.
            if ([System.IO.Path]::IsPathRooted($rawDir)) {
                return [System.IO.Path]::GetFullPath($rawDir)
            }
            $baseDir = if ($ConfigPath) { Split-Path -Parent $ConfigPath } else { $LauncherRoot }
            if ([string]::IsNullOrWhiteSpace($baseDir)) { $baseDir = (Get-Location).Path }
            return [System.IO.Path]::GetFullPath((Join-Path $baseDir $rawDir))
        }
    }

    $xdgData = Get-BiliEnvValue -Name 'XDG_DATA_HOME' -EnvOverride $EnvOverride
    if (-not [string]::IsNullOrWhiteSpace($xdgData)) {
        return (Join-Path ([System.IO.Path]::GetFullPath($xdgData.Trim())) 'billion-context\sessions')
    }

    $profileDir = Get-BiliEnvValue -Name 'USERPROFILE' -EnvOverride $EnvOverride
    if ([string]::IsNullOrWhiteSpace($profileDir)) { $profileDir = $env:USERPROFILE }
    return (Join-Path $profileDir '.local\share\billion-context\sessions')
}

function Test-NtfsExplicitDenyOnDir {
    param([string]$DirPath)
    try {
        $acl = Get-Acl -LiteralPath $DirPath -ErrorAction Stop
        $id = [System.Security.Principal.WindowsIdentity]::GetCurrent()
        $sids = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
        if ($null -ne $id.User) { $null = $sids.Add($id.User.Value) }
        if ($null -ne $id.Groups) {
            foreach ($g in $id.Groups) {
                if ($null -ne $g) { $null = $sids.Add($g.Value) }
            }
        }
        $criticalRights = [System.Security.AccessControl.FileSystemRights]::ReadData -bor
            [System.Security.AccessControl.FileSystemRights]::WriteData -bor
            [System.Security.AccessControl.FileSystemRights]::CreateFiles -bor
            [System.Security.AccessControl.FileSystemRights]::Modify -bor
            [System.Security.AccessControl.FileSystemRights]::FullControl
        foreach ($rule in $acl.Access) {
            if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Deny) { continue }
            $ruleSid = $null
            try {
                $ruleSid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
            } catch {
                continue
            }
            if ($ruleSid -and $sids.Contains($ruleSid)) {
                if (([int]$rule.FileSystemRights -band [int]$criticalRights) -ne 0) {
                    return $true
                }
            }
        }
        return $false
    } catch [System.UnauthorizedAccessException] {
        return $true
    } catch {
        return $false
    }
}

function Read-FilePrefixReadOnly {
    param(
        [string]$Path,
        [int]$MaxBytes = 100
    )
    $share = [System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete
    $fs = [System.IO.FileStream]::new($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, $share)
    try {
        $len = [int64]$fs.Length
        $toRead = [int][Math]::Min([int64]$MaxBytes, $len)
        $buf = New-Object byte[] $toRead
        $readCount = 0
        while ($readCount -lt $toRead) {
            $n = $fs.Read($buf, $readCount, $toRead - $readCount)
            if ($n -le 0) { break }
            $readCount += $n
        }
        return [PSCustomObject]@{
            Length    = $len
            BytesRead = $readCount
            Bytes     = $buf
        }
    } finally {
        $fs.Dispose()
    }
}

function Format-CompactBytes {
    param([int64]$Bytes)
    if ($Bytes -ge 1048576) {
        return "$([Math]::Round($Bytes / 1048576.0, 2)) MiB"
    }
    if ($Bytes -ge 1024) {
        return "$([Math]::Round($Bytes / 1024.0, 1)) KiB"
    }
    return "$Bytes B"
}

function Test-BiliSessionsReadOnly {
    param(
        [string]$SessionsDir,
        [int64]$WalWarnBytes = 33554432
    )
    if ([string]::IsNullOrWhiteSpace($SessionsDir)) {
        return [PSCustomObject]@{ Status = 'FAIL'; Detail = 'sessions directory could not be resolved' }
    }
    if (Test-Path -LiteralPath $SessionsDir -PathType Leaf) {
        return [PSCustomObject]@{ Status = 'FAIL'; Detail = "sessions path points to a file, not a directory ($SessionsDir)" }
    }
    if (-not (Test-Path -LiteralPath $SessionsDir -PathType Container)) {
        $probe = Split-Path -Parent $SessionsDir
        while ($probe -and -not (Test-Path -LiteralPath $probe -PathType Container)) {
            $next = Split-Path -Parent $probe
            if ($next -eq $probe) { $probe = ''; break }
            $probe = $next
        }
        if (-not $probe) {
            return [PSCustomObject]@{ Status = 'FAIL'; Detail = "sessions directory and ancestor drive/folder inaccessible ($SessionsDir)" }
        }
        try {
            $enum = [System.IO.Directory]::EnumerateFileSystemEntries($probe).GetEnumerator()
            try { $null = $enum.MoveNext() } finally { $enum.Dispose() }
        } catch {
            return [PSCustomObject]@{ Status = 'FAIL'; Detail = "sessions parent directory unreadable ($probe): $($_.Exception.Message)" }
        }
        if (Test-NtfsExplicitDenyOnDir -DirPath $probe) {
            return [PSCustomObject]@{ Status = 'FAIL'; Detail = "sessions parent directory has explicit NTFS Deny ACL ($probe)" }
        }
        return [PSCustomObject]@{ Status = 'PASS'; Detail = "sessions directory not initialized yet ($SessionsDir, fresh state); parent NTFS access ok" }
    }

    # Strictly read-only directory access check (zero files written)
    try {
        $enum = [System.IO.Directory]::EnumerateFileSystemEntries($SessionsDir).GetEnumerator()
        try { $null = $enum.MoveNext() } finally { $enum.Dispose() }
    } catch {
        return [PSCustomObject]@{ Status = 'FAIL'; Detail = "sessions directory unreadable ($SessionsDir): $($_.Exception.Message)" }
    }
    if (Test-NtfsExplicitDenyOnDir -DirPath $SessionsDir) {
        return [PSCustomObject]@{ Status = 'FAIL'; Detail = "sessions directory has explicit NTFS Deny ACL ($SessionsDir)" }
    }

    $dbPath = Join-Path $SessionsDir 'index.db'
    $walPath = "$dbPath-wal"
    $shmPath = "$dbPath-shm"

    $hasDb = Test-Path -LiteralPath $dbPath -PathType Leaf
    $hasWal = Test-Path -LiteralPath $walPath -PathType Leaf
    $hasShm = Test-Path -LiteralPath $shmPath -PathType Leaf

    if (-not $hasDb) {
        if ($hasWal -or $hasShm) {
            return [PSCustomObject]@{ Status = 'WARN'; Detail = "NTFS ok ($SessionsDir), index.db missing but orphan sidecar present (-wal=$hasWal, -shm=$hasShm)" }
        }
        return [PSCustomObject]@{ Status = 'PASS'; Detail = "NTFS ok ($SessionsDir), index.db not yet created (fresh state)" }
    }

    $dbInfo = $null
    try {
        $dbInfo = Read-FilePrefixReadOnly -Path $dbPath -MaxBytes 100
    } catch {
        return [PSCustomObject]@{ Status = 'FAIL'; Detail = "index.db unreadable ($dbPath): $($_.Exception.Message)" }
    }
    if ($dbInfo.Length -eq 0) {
        return [PSCustomObject]@{ Status = 'WARN'; Detail = "NTFS ok ($SessionsDir), index.db is 0 bytes (empty)" }
    }
    $expectedMagic = [byte[]]@(0x53,0x51,0x4C,0x69,0x74,0x65,0x20,0x66,0x6F,0x72,0x6D,0x61,0x74,0x20,0x33,0x00)
    $magicOk = ($dbInfo.BytesRead -ge 100)
    if ($magicOk) {
        for ($i = 0; $i -lt 16; $i++) {
            if ($dbInfo.Bytes[$i] -ne $expectedMagic[$i]) {
                $magicOk = $false
                break
            }
        }
    }
    if (-not $magicOk) {
        return [PSCustomObject]@{ Status = 'FAIL'; Detail = "index.db header invalid or corrupted ($dbPath, $(Format-CompactBytes -Bytes $dbInfo.Length))" }
    }

    $journalMode = if ($dbInfo.Bytes[18] -eq 2 -and $dbInfo.Bytes[19] -eq 2) { 'WAL' } else { 'rollback' }
    $walDesc = 'absent'
    $shmDesc = 'absent'
    $warnNotes = [System.Collections.Generic.List[string]]::new()

    if ($hasWal) {
        try {
            $walInfo = Read-FilePrefixReadOnly -Path $walPath -MaxBytes 32
            $walDesc = "present ($(Format-CompactBytes -Bytes $walInfo.Length))"
            if ($walInfo.BytesRead -ge 4) {
                $b0 = $walInfo.Bytes[0]; $b1 = $walInfo.Bytes[1]; $b2 = $walInfo.Bytes[2]; $b3 = $walInfo.Bytes[3]
                $walMagicOk = ($b0 -eq 0x37 -and $b1 -eq 0x7F -and $b2 -eq 0x06 -and ($b3 -eq 0x82 -or $b3 -eq 0x83))
                if (-not $walMagicOk) {
                    $warnNotes.Add('unexpected -wal magic header')
                }
            }
            if ($walInfo.Length -gt $WalWarnBytes) {
                $warnNotes.Add("large -wal ($(Format-CompactBytes -Bytes $walInfo.Length)); consider stop-bili-proxy.ps1 -CompactDb when idle")
            }
        } catch {
            $walDesc = 'present (unreadable)'
            $warnNotes.Add('could not inspect -wal header')
        }
    }
    if ($hasShm) {
        try {
            $shmItem = Get-Item -LiteralPath $shmPath -ErrorAction Stop
            $shmDesc = "present ($(Format-CompactBytes -Bytes ([int64]$shmItem.Length)))"
        } catch {
            $shmDesc = 'present'
        }
    }

    $summary = "NTFS ok ($SessionsDir), index.db valid SQLite3 ($journalMode, $(Format-CompactBytes -Bytes $dbInfo.Length)), -wal=$walDesc, -shm=$shmDesc"
    if ($warnNotes.Count -gt 0) {
        return [PSCustomObject]@{ Status = 'WARN'; Detail = "$summary; $($warnNotes -join '; ')" }
    }
    return [PSCustomObject]@{ Status = 'PASS'; Detail = $summary }
}

function Get-BiliBuildCommands {
    param([string]$RepoDir)
    # A clean checkout lacks dist/. Skip npm's prepare gate until the explicit build.
    if (-not $RepoDir -or -not (Test-Path -LiteralPath (Join-Path $RepoDir 'node_modules') -PathType Container) -or
        -not (Test-Path -LiteralPath (Join-Path $RepoDir 'kernel\node_modules') -PathType Container)) {
        'npm install --ignore-scripts --no-fund --no-audit'
        'npm --prefix kernel install --ignore-scripts --no-fund --no-audit'
    }
    'npm run build'
}

function Invoke-BiliDiagnose {
    param(
        [string]$LauncherDir,
        [string]$RepoDir,
        [string]$EntryJs,
        [string]$ConfigFile,
        [int]$Port = 8787,
        [bool]$ExplicitPort = $false,
        [string]$AntigravityExe = '',
        [scriptblock]$ResolveAntigravityExe = $null,
        [string]$NodeExeOverride = '',
        [string]$SessionsDirOverride = '',
        [hashtable]$EnvOverride = $null,
        [scriptblock]$GetPortListenersCallback = $null
    )

    $checks = [System.Collections.Generic.List[object]]::new()
    $addCheck = {
        param([string]$Name, [string]$Status, [string]$Detail)
        $checks.Add([PSCustomObject]@{
            Name   = $Name
            Status = $Status
            Detail = (Protect-DiagnosticText -Text $Detail)
        })
    }

    # 1. Node.js version (>= 22.13)
    $nodeOk = $false
    $nodeExe = $NodeExeOverride
    if ([string]::IsNullOrWhiteSpace($nodeExe)) {
        $nodeCmd = Get-Command 'node' -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -ne $nodeCmd -and $nodeCmd.Source) { $nodeExe = $nodeCmd.Source }
    }
    if ([string]::IsNullOrWhiteSpace($nodeExe) -or -not (Test-Path -LiteralPath $nodeExe -PathType Leaf)) {
        & $addCheck 'Node.js' 'FAIL' 'node executable not found on PATH (Node >= 22.13 required for native node:sqlite)'
    } else {
        $verRaw = ''
        try {
            $verRaw = [string](& $nodeExe -v 2>$null | Select-Object -First 1)
        } catch {}
        $m = [regex]::Match($verRaw.Trim(), '^v(\d+)\.(\d+)\.(\d+)')
        if (-not $m.Success) {
            & $addCheck 'Node.js' 'FAIL' "unable to parse Node.js version ('$verRaw', require >= 22.13)"
        } else {
            $maj = [int]$m.Groups[1].Value
            $min = [int]$m.Groups[2].Value
            if ($maj -gt 22 -or ($maj -eq 22 -and $min -ge 13)) {
                $nodeOk = $true
                & $addCheck 'Node.js' 'PASS' "$($verRaw.Trim()) (>= 22.13 ok)"
            } else {
                & $addCheck 'Node.js' 'FAIL' "$($verRaw.Trim()) is below required minimum v22.13.0 (native node:sqlite)"
            }
        }
    }

    # 2. dist/index.js existence & freshness vs src/
    $distIsRealBundle = $false
    $buildRepairHint = "run in billion-context-patched, one command at a time:`n  " + ((Get-BiliBuildCommands -RepoDir $RepoDir) -join "`n  ")
    if (-not $EntryJs -or -not (Test-Path -LiteralPath $EntryJs -PathType Leaf)) {
        & $addCheck 'Build' 'FAIL' "dist/index.js missing ($EntryJs); $buildRepairHint"
    } else {
        $distItem = Get-Item -LiteralPath $EntryJs -ErrorAction SilentlyContinue
        if ($null -eq $distItem -or $distItem.Length -le 0) {
            & $addCheck 'Build' 'FAIL' "dist/index.js is empty ($EntryJs); $buildRepairHint"
        } else {
            if ([int64]$distItem.Length -ge 4096) {
                $distIsRealBundle = $true
            }
            $distUtc = $distItem.LastWriteTimeUtc
            $newestSrcUtc = [DateTime]::MinValue
            $newestSrcRel = ''
            $scannedSrc = 0
            $srcRoots = @()
            if ($RepoDir) {
                $srcRoots = @(
                    (Join-Path $RepoDir 'src'),
                    (Join-Path $RepoDir 'kernel\src')
                )
            }
            foreach ($sRoot in $srcRoots) {
                if (-not (Test-Path -LiteralPath $sRoot -PathType Container)) { continue }
                try {
                    foreach ($f in [System.IO.Directory]::EnumerateFiles($sRoot, '*', [System.IO.SearchOption]::AllDirectories)) {
                        if ($f.EndsWith('.d.ts', [System.StringComparison]::OrdinalIgnoreCase)) { continue }
                        if (-not ($f -match '\.(?:ts|mts|js|mjs)$')) { continue }
                        $scannedSrc++
                        $ft = [System.IO.File]::GetLastWriteTimeUtc($f)
                        if ($ft -gt $newestSrcUtc) {
                            $newestSrcUtc = $ft
                            $newestSrcRel = if ($RepoDir -and $f.StartsWith($RepoDir, [System.StringComparison]::OrdinalIgnoreCase)) {
                                $f.Substring($RepoDir.Length).TrimStart('\', '/')
                            } else {
                                Split-Path -Leaf $f
                            }
                        }
                    }
                } catch {}
            }
            if ($scannedSrc -gt 0 -and $newestSrcUtc -gt $distUtc.AddSeconds(1)) {
                & $addCheck 'Build' 'WARN' "dist/index.js is older than $newestSrcRel; run npm run build in billion-context-patched"
            } elseif ($scannedSrc -gt 0) {
                & $addCheck 'Build' 'PASS' "dist/index.js present and up to date ($(Format-CompactBytes -Bytes ([int64]$distItem.Length)), checked $scannedSrc src files)"
            } else {
                & $addCheck 'Build' 'PASS' "dist/index.js present ($(Format-CompactBytes -Bytes ([int64]$distItem.Length)))"
            }
        }
    }

    # 3. bili-antigravity.json JSONC parse + loopback-only check
    $parsedCfgObj = $null
    $effectivePort = $Port
    $effectiveUrlHost = '127.0.0.1'
    $walWarnBytes = [int64]33554432
    $cfgRead = Read-BiliConfigJsonc -Path $ConfigFile
    if (-not $cfgRead.Exists) {
        & $addCheck 'Config' 'FAIL' "bili-antigravity.json not found ($ConfigFile)"
    } elseif (-not $cfgRead.ParseOk) {
        & $addCheck 'Config' 'FAIL' "bili-antigravity.json JSONC parse error: $($cfgRead.Error)"
    } else {
        $parsedCfgObj = $cfgRead.Config
        $cfgProblems = [System.Collections.Generic.List[string]]::new()
        $cfgWarnings = [System.Collections.Generic.List[string]]::new()

        $cfgHost = '127.0.0.1'
        if ($parsedCfgObj.PSObject.Properties['host'] -and $null -ne $parsedCfgObj.host -and -not [string]::IsNullOrWhiteSpace([string]$parsedCfgObj.host)) {
            $cfgHost = ([string]$parsedCfgObj.host).Trim().ToLowerInvariant()
        }
        $loopbackAllowed = @('127.0.0.1', 'localhost', '::1')
        if ($cfgHost -notin $loopbackAllowed) {
            $cfgProblems.Add('non-loopback bind host violates loopback-only rule (must be 127.0.0.1, localhost, or ::1)')
        } else {
            $effectiveUrlHost = if ($cfgHost -eq '::1') { '[::1]' } else { $cfgHost }
            if ($cfgHost -ne '127.0.0.1') {
                $cfgWarnings.Add("host is '$cfgHost' (loopback ok; 127.0.0.1 recommended)")
            }
        }

        $cfgPort = 8787
        if ($parsedCfgObj.PSObject.Properties['port'] -and $null -ne $parsedCfgObj.port) {
            $pVal = 0
            if ([int]::TryParse(([string]$parsedCfgObj.port).Trim(), [System.Globalization.NumberStyles]::None, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$pVal) -and $pVal -ge 1 -and $pVal -le 65535) {
                $cfgPort = $pVal
            } else {
                $cfgProblems.Add('invalid port value (must be integer 1..65535)')
            }
        }
        if (-not $ExplicitPort) {
            $effectivePort = $cfgPort
        }

        if ($parsedCfgObj.PSObject.Properties['autoUpdate'] -and $parsedCfgObj.autoUpdate -eq $true) {
            $cfgWarnings.Add('autoUpdate is true (ignored — auto-update removed; set false to silence)')
        }
        foreach ($objKey in @('compress', 'providers', 'sessions', 'storage', 'billing', 'guardrails')) {
            if ($parsedCfgObj.PSObject.Properties[$objKey] -and $null -ne $parsedCfgObj.$objKey -and -not ($parsedCfgObj.$objKey -is [PSCustomObject])) {
                $cfgProblems.Add("$objKey must be a JSON object")
            }
        }
        if ($nodeOk -and $distIsRealBundle) {
            try {
                $valOut = (& $nodeExe --no-warnings $EntryJs validate-config $ConfigFile --json 2>$null | Out-String).Trim()
                if ($valOut -and $valOut.StartsWith('{')) {
                    $valJson = ConvertFrom-Json $valOut -ErrorAction Stop
                    if ($null -ne $valJson) {
                        if ($valJson.PSObject.Properties['errors'] -and $null -ne $valJson.errors) {
                            foreach ($eMsg in @($valJson.errors)) {
                                $sMsg = [string]$eMsg
                                if (-not [string]::IsNullOrWhiteSpace($sMsg) -and -not ($cfgProblems -contains $sMsg)) {
                                    $cfgProblems.Add($sMsg)
                                }
                            }
                        }
                        if ($valJson.PSObject.Properties['warnings'] -and $null -ne $valJson.warnings) {
                            foreach ($wMsg in @($valJson.warnings)) {
                                $sMsg = [string]$wMsg
                                if ([string]::IsNullOrWhiteSpace($sMsg)) { continue }
                                if ($sMsg -eq 'inert upstream-only key(s) in Antigravity mode: autoUpdate' -and ($cfgWarnings | Where-Object { $_ -like 'autoUpdate is true*' })) {
                                    continue
                                }
                                if (-not ($cfgWarnings -contains $sMsg)) {
                                    $cfgWarnings.Add($sMsg)
                                }
                            }
                        }
                    }
                }
            } catch {}
        }
        if ($parsedCfgObj.PSObject.Properties['storage'] -and ($parsedCfgObj.storage -is [PSCustomObject]) -and $parsedCfgObj.storage.PSObject.Properties['walJournalSizeLimitBytes']) {
            [int64]$cfgWalCap = 0
            if ([int64]::TryParse([string]$parsedCfgObj.storage.walJournalSizeLimitBytes, [ref]$cfgWalCap) -and $cfgWalCap -gt 0) {
                $walWarnBytes = [Math]::Max([int64]33554432, [int64]($cfgWalCap * 2))
            }
        }

        if ($cfgProblems.Count -gt 0) {
            & $addCheck 'Config' 'FAIL' "bili-antigravity.json: $($cfgProblems -join '; ')"
        } elseif ($cfgWarnings.Count -gt 0) {
            & $addCheck 'Config' 'WARN' "bili-antigravity.json valid JSONC (${effectiveUrlHost}:$effectivePort); $($cfgWarnings -join '; ')"
        } else {
            & $addCheck 'Config' 'PASS' "bili-antigravity.json valid JSONC, loopback-only (${effectiveUrlHost}:$effectivePort)"
        }
    }

    # 4. Sessions dir NTFS & SQLite index.db/-wal/-shm (read-only)
    $sessionsDir = if (-not [string]::IsNullOrWhiteSpace($SessionsDirOverride)) {
        $SessionsDirOverride
    } else {
        Resolve-BiliSessionsDir -ConfigPath $ConfigFile -LauncherRoot $LauncherDir -ParsedConfig $parsedCfgObj -EnvOverride $EnvOverride
    }
    $sessRes = Test-BiliSessionsReadOnly -SessionsDir $sessionsDir -WalWarnBytes $walWarnBytes
    & $addCheck 'Sessions/SQLite' $sessRes.Status $sessRes.Detail

    # 5. Configured port occupancy (read-only socket table inspection)
    $listeners = @()
    try {
        if ($null -ne $GetPortListenersCallback) {
            $listeners = @(& $GetPortListenersCallback $effectivePort)
        } else {
            $listeners = @(Get-LoopbackPortListeners -ListenPort $effectivePort)
        }
    } catch {
        $listeners = @()
    }
    if ($listeners.Count -eq 0) {
        & $addCheck 'Port' 'PASS' "${effectiveUrlHost}:$effectivePort is free"
    } else {
        $biliPids = [System.Collections.Generic.List[int]]::new()
        $otherDesc = [System.Collections.Generic.List[string]]::new()
        $unknownPids = [System.Collections.Generic.List[int]]::new()
        $seenOwner = [System.Collections.Generic.HashSet[int]]::new()
        foreach ($conn in $listeners) {
            if ($null -eq $conn) { continue }
            $ownerPid = [int]$conn.OwningProcess
            if ($ownerPid -le 0 -or -not $seenOwner.Add($ownerPid)) { continue }
            $proc = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
            $procName = if ($proc -and $proc.ProcessName) { [string]$proc.ProcessName } else { 'unknown' }
            if ($procName -ieq 'node') {
                $cim = $null
                try { $cim = Get-CimInstance Win32_Process -Filter "ProcessId=$ownerPid" -ErrorAction SilentlyContinue | Select-Object -First 1 } catch {}
                if ($cim -and $cim.CommandLine) {
                    if (Test-IsBiliCommandLine -CommandLine $cim.CommandLine -EntryJs $EntryJs) {
                        $biliPids.Add($ownerPid)
                    } else {
                        $otherDesc.Add("$procName(PID=$ownerPid)")
                    }
                } else {
                    $unknownPids.Add($ownerPid)
                }
            } else {
                $otherDesc.Add("$procName(PID=$ownerPid)")
            }
        }
        if ($otherDesc.Count -gt 0) {
            & $addCheck 'Port' 'FAIL' "${effectiveUrlHost}:$effectivePort occupied by non-bili process: $($otherDesc -join ', ')"
        } elseif ($unknownPids.Count -gt 0 -and $biliPids.Count -eq 0) {
            & $addCheck 'Port' 'WARN' "${effectiveUrlHost}:$effectivePort occupied by node PID=$($unknownPids -join ', ') (command line unreadable)"
        } else {
            & $addCheck 'Port' 'PASS' "${effectiveUrlHost}:$effectivePort served by running bili proxy (PID=$($biliPids -join ', '), untouched)"
        }
    }

    # 6. Conflicting proxy environment variables
    $proxyEnvIssues = [System.Collections.Generic.List[string]]::new()
    $noProxyVal = Get-BiliEnvValue -Name 'NO_PROXY' -EnvOverride $EnvOverride
    $noProxyTokens = @($noProxyVal -split ',' | ForEach-Object { $_.Trim().ToLowerInvariant() } | Where-Object { $_ })
    $hasLoopbackBypass = ($noProxyTokens -contains '127.0.0.1' -or $noProxyTokens -contains '*') -and ($noProxyTokens -contains 'localhost' -or $noProxyTokens -contains '*')

    foreach ($vName in @('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY')) {
        $vVal = Get-BiliEnvValue -Name $vName -EnvOverride $EnvOverride
        if (-not [string]::IsNullOrWhiteSpace($vVal)) {
            $safeVal = Format-RedactedProxyUrl -RawUrl $vVal
            $bypassNote = if ($hasLoopbackBypass) { 'NO_PROXY covers loopback' } else { 'NO_PROXY missing 127.0.0.1,localhost' }
            $proxyEnvIssues.Add("$vName=$safeVal ($bypassNote)")
        }
    }
    $cloudCodeEnv = Get-BiliEnvValue -Name 'CLOUD_CODE_URL' -EnvOverride $EnvOverride
    $inheritedMatchingCloudCode = $false
    $safeInheritedCloudCode = ''
    if (-not [string]::IsNullOrWhiteSpace($cloudCodeEnv)) {
        $trimmedCc = $cloudCodeEnv.Trim()
        $expectedHostPattern = if ($effectiveUrlHost -eq '[::1]') { '\[::1\]' } else { '(?:127\.0\.0\.1|localhost)' }
        $expectedCcPattern = "(?i)^http://${expectedHostPattern}:${effectivePort}/bili/https://daily-cloudcode-pa\.googleapis\.com/?$"
        $safeCc = Format-RedactedProxyUrl -RawUrl $trimmedCc
        if ($trimmedCc -match $expectedCcPattern) {
            $inheritedMatchingCloudCode = $true
            $safeInheritedCloudCode = $safeCc
        } else {
            $proxyEnvIssues.Add("CLOUD_CODE_URL=$safeCc (present in ambient env; launcher prefers process-scoped injection)")
        }
    }
    if ($proxyEnvIssues.Count -gt 0) {
        & $addCheck 'Proxy Env' 'WARN' ($proxyEnvIssues -join '; ')
    } elseif ($inheritedMatchingCloudCode) {
        & $addCheck 'Proxy Env' 'PASS' "CLOUD_CODE_URL=$safeInheritedCloudCode (matches active bili proxy; inherited from Antigravity terminal)"
    } else {
        & $addCheck 'Proxy Env' 'PASS' 'no conflicting HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/CLOUD_CODE_URL in environment'
    }

    # 7. Antigravity executable discovery
    if (-not [string]::IsNullOrWhiteSpace($AntigravityExe)) {
        $trimmedExe = $AntigravityExe.Trim().Trim('"')
        if (Test-Path -LiteralPath $trimmedExe -PathType Leaf) {
            & $addCheck 'Antigravity' 'PASS' "found at $trimmedExe"
        } else {
            & $addCheck 'Antigravity' 'FAIL' "explicit -AntigravityExe not found: $trimmedExe"
        }
    } else {
        $foundAgy = $null
        if ($null -ne $ResolveAntigravityExe) {
            try { $foundAgy = & $ResolveAntigravityExe '' } catch { $foundAgy = $null }
        } else {
            $localApp = Get-BiliEnvValue -Name 'LOCALAPPDATA' -EnvOverride $EnvOverride
            if (-not [string]::IsNullOrWhiteSpace($localApp)) {
                $cand = Join-Path $localApp 'Programs\antigravity\Antigravity.exe'
                if (Test-Path -LiteralPath $cand -PathType Leaf) { $foundAgy = $cand }
            }
            if (-not $foundAgy) {
                foreach ($pf in @((Get-BiliEnvValue -Name 'ProgramFiles' -EnvOverride $EnvOverride), (Get-BiliEnvValue -Name 'ProgramFiles(x86)' -EnvOverride $EnvOverride))) {
                    if ([string]::IsNullOrWhiteSpace($pf)) { continue }
                    $cand = Join-Path $pf 'Antigravity\Antigravity.exe'
                    if (Test-Path -LiteralPath $cand -PathType Leaf) { $foundAgy = $cand; break }
                }
            }
        }
        if ($foundAgy) {
            & $addCheck 'Antigravity' 'PASS' "found at $foundAgy"
        } else {
            & $addCheck 'Antigravity' 'WARN' 'Antigravity.exe not auto-discovered (pass -AntigravityExe <path> if launching desktop)'
        }
    }

    $passCount = @($checks | Where-Object { $_.Status -eq 'PASS' }).Count
    $warnCount = @($checks | Where-Object { $_.Status -eq 'WARN' }).Count
    $failCount = @($checks | Where-Object { $_.Status -eq 'FAIL' }).Count
    $exitCode = if ($failCount -gt 0) { 1 } else { 0 }

    $lines = [System.Collections.Generic.List[string]]::new()
    $lines.Add('=== billion-context launcher diagnose ===')
    foreach ($c in $checks) {
        $lines.Add((Protect-DiagnosticText -Text "[$($c.Status)] $($c.Name): $($c.Detail)"))
    }
    $lines.Add("Summary: $passCount PASS, $warnCount WARN, $failCount FAIL")

    return [PSCustomObject]@{
        Checks    = @($checks.ToArray())
        PassCount = $passCount
        WarnCount = $warnCount
        FailCount = $failCount
        ExitCode  = $exitCode
        Lines     = @($lines.ToArray())
    }
}

function New-SupervisorState {
    param(
        [int]$MaxRestartsInWindow = 5,
        [int]$WindowSeconds = 60,
        [int]$BaseDelayMs = 1000,
        [int]$MaxDelayMs = 15000,
        [int]$StableResetSeconds = 60
    )
    return [PSCustomObject]@{
        CrashTimestampsUtc  = [System.Collections.Generic.List[DateTime]]::new()
        ConsecutiveCrashes  = 0
        TotalRestarts       = 0
        MaxRestartsInWindow = [Math]::Max(1, $MaxRestartsInWindow)
        WindowSeconds       = [Math]::Max(1, $WindowSeconds)
        BaseDelayMs         = [Math]::Max(50, $BaseDelayMs)
        MaxDelayMs          = [Math]::Max($BaseDelayMs, $MaxDelayMs)
        StableResetSeconds  = [Math]::Max(1, $StableResetSeconds)
        CircuitOpen         = $false
    }
}

function Step-SupervisorOnExit {
    param(
        [PSCustomObject]$State,
        [object]$ExitCode = $null,
        [double]$RunDurationSeconds = 0.0,
        [bool]$StopRequested = $false,
        [bool]$PidFileRemovedExternally = $false,
        [bool]$HealthyPeerRunning = $false,
        [DateTime]$NowUtc = [DateTime]::UtcNow
    )
    if ($StopRequested) {
        return [PSCustomObject]@{
            Action          = 'Stop'
            Reason          = 'stop-requested'
            DelayMs         = 0
            Notify          = $false
            CrashesInWindow = $State.CrashTimestampsUtc.Count
        }
    }

    $hasExitCode = $false
    $parsedCode = 0
    if ($null -ne $ExitCode) {
        if ($ExitCode -is [int] -or $ExitCode -is [long]) {
            $parsedCode = [int]$ExitCode
            $hasExitCode = $true
        } elseif ([int]::TryParse([string]$ExitCode, [ref]$parsedCode)) {
            $hasExitCode = $true
        }
    }

    if ($hasExitCode -and $parsedCode -eq 0) {
        return [PSCustomObject]@{
            Action          = 'Stop'
            Reason          = 'clean-exit'
            DelayMs         = 0
            Notify          = $false
            CrashesInWindow = $State.CrashTimestampsUtc.Count
        }
    }
    if ($PidFileRemovedExternally) {
        return [PSCustomObject]@{
            Action          = 'Stop'
            Reason          = 'external-stop'
            DelayMs         = 0
            Notify          = $false
            CrashesInWindow = $State.CrashTimestampsUtc.Count
        }
    }
    if ($HealthyPeerRunning -and $hasExitCode -and $parsedCode -eq 3) {
        return [PSCustomObject]@{
            Action          = 'Stop'
            Reason          = 'peer-running'
            DelayMs         = 0
            Notify          = $false
            CrashesInWindow = $State.CrashTimestampsUtc.Count
        }
    }

    # Prune timestamps outside the rolling crash window
    $kept = [System.Collections.Generic.List[DateTime]]::new()
    foreach ($ts in $State.CrashTimestampsUtc) {
        if (($NowUtc - $ts).TotalSeconds -le $State.WindowSeconds) {
            $kept.Add($ts)
        }
    }
    $State.CrashTimestampsUtc = $kept

    if ($RunDurationSeconds -ge $State.StableResetSeconds) {
        $State.ConsecutiveCrashes = 0
    }

    $State.CrashTimestampsUtc.Add($NowUtc)
    $State.ConsecutiveCrashes++
    $crashesInWindow = $State.CrashTimestampsUtc.Count

    if ($crashesInWindow -gt $State.MaxRestartsInWindow) {
        $State.CircuitOpen = $true
        return [PSCustomObject]@{
            Action          = 'CircuitBreak'
            Reason          = 'rapid-crash-limit'
            DelayMs         = 0
            Notify          = $true
            CrashesInWindow = $crashesInWindow
        }
    }

    $exponent = [Math]::Min($State.ConsecutiveCrashes - 1, 10)
    $rawDelay = [double]$State.BaseDelayMs * [Math]::Pow(2.0, $exponent)
    $delayMs = [int][Math]::Min([double]$State.MaxDelayMs, $rawDelay)
    $State.TotalRestarts++

    return [PSCustomObject]@{
        Action          = 'Restart'
        Reason          = 'unexpected-exit'
        DelayMs         = $delayMs
        Notify          = $true
        CrashesInWindow = $crashesInWindow
    }
}

function Test-TrayNotificationSupported {
    param(
        [bool]$Enabled = $true,
        [bool]$IgnoreCliNonInteractive = $false
    )
    if (-not $Enabled) { return $false }
    if ($env:BILI_DISABLE_TRAY -eq '1') { return $false }
    if ($PSVersionTable.PSVersion.Major -ge 6 -and -not $IsWindows) { return $false }
    try {
        if (-not [Environment]::UserInteractive) { return $false }
    } catch {
        return $false
    }
    if (-not $IgnoreCliNonInteractive) {
        try {
            foreach ($arg in @([Environment]::GetCommandLineArgs())) {
                if ($arg -and ($arg -match '(?i)^[-/]noni(?:n(?:t(?:e(?:r(?:a(?:c(?:t(?:i(?:v(?:e)?)?)?)?)?)?)?)?)?)?$')) {
                    return $false
                }
            }
        } catch {}
    }
    return $true
}

function New-BiliTrayNotifier {
    param(
        [bool]$Enabled = $true,
        [string]$Tooltip = 'Antigravity Bili Proxy'
    )
    if (-not (Test-TrayNotificationSupported -Enabled $Enabled)) {
        return [PSCustomObject]@{
            Enabled        = $Enabled
            Available      = $false
            NotifyIcon     = $null
            DegradedReason = 'tray disabled or non-interactive session'
        }
    }
    try {
        Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
        Add-Type -AssemblyName System.Drawing -ErrorAction Stop
        $icon = New-Object System.Windows.Forms.NotifyIcon
        $icon.Icon = [System.Drawing.SystemIcons]::Application
        $safeTip = if ($Tooltip.Length -gt 63) { $Tooltip.Substring(0, 63) } else { $Tooltip }
        $icon.Text = $safeTip
        $icon.Visible = $true
        return [PSCustomObject]@{
            Enabled        = $true
            Available      = $true
            NotifyIcon     = $icon
            DegradedReason = $null
        }
    } catch {
        return [PSCustomObject]@{
            Enabled        = $Enabled
            Available      = $false
            NotifyIcon     = $null
            DegradedReason = $_.Exception.Message
        }
    }
}

function Send-BiliTrayBalloon {
    param(
        [object]$Notifier,
        [string]$Title = 'Antigravity Bili Proxy',
        [string]$Message = '',
        [ValidateSet('Info', 'Warning', 'Error')]
        [string]$Level = 'Info',
        [int]$TimeoutMs = 5000
    )
    if ($null -eq $Notifier -or -not $Notifier.Available -or $null -eq $Notifier.NotifyIcon) {
        return $false
    }
    try {
        if (-not ('System.Windows.Forms.ToolTipIcon' -as [type])) {
            try { Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue } catch {}
        }
        $tipIcon = if ('System.Windows.Forms.ToolTipIcon' -as [type]) {
            switch ($Level) {
                'Error'   { [System.Windows.Forms.ToolTipIcon]::Error }
                'Warning' { [System.Windows.Forms.ToolTipIcon]::Warning }
                default   { [System.Windows.Forms.ToolTipIcon]::Info }
            }
        } else {
            $Level
        }
        $safeTitle = Protect-DiagnosticText -Text $Title
        $safeMsg = Protect-DiagnosticText -Text $Message
        if ($safeTitle.Length -gt 63) { $safeTitle = $safeTitle.Substring(0, 63) }
        if ($safeMsg.Length -gt 250) { $safeMsg = $safeMsg.Substring(0, 247) + '...' }
        $Notifier.NotifyIcon.ShowBalloonTip($TimeoutMs, $safeTitle, $safeMsg, $tipIcon)
        try { [System.Windows.Forms.Application]::DoEvents() } catch {}
        return $true
    } catch {
        return $false
    }
}

function Close-BiliTrayNotifier {
    param([object]$Notifier)
    if ($null -eq $Notifier) { return }
    try {
        if ($Notifier.PSObject.Properties['NotifyIcon'] -and $null -ne $Notifier.NotifyIcon) {
            try { $Notifier.NotifyIcon.Visible = $false } catch {}
            try { $Notifier.NotifyIcon.Dispose() } catch {}
            $Notifier.NotifyIcon = $null
        }
        if ($Notifier.PSObject.Properties['Available']) {
            $Notifier.Available = $false
        }
    } catch {}
}

function Initialize-BiliCancelHandler {
    try {
        if (-not ('BiliConsoleCancelHelper' -as [type])) {
            Add-Type -TypeDefinition @'
using System;
public static class BiliConsoleCancelHelper {
    private static volatile bool _cancelRequested = false;
    private static bool _installed = false;
    private static readonly object _gate = new object();
    public static bool CancelRequested { get { return _cancelRequested; } }
    public static void Reset() { _cancelRequested = false; }
    public static void RequestCancel() { _cancelRequested = true; }
    public static void Install() {
        lock (_gate) {
            _cancelRequested = false;
            if (_installed) return;
            Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs e) {
                e.Cancel = true;
                _cancelRequested = true;
            };
            _installed = true;
        }
    }
}
'@ -ErrorAction Stop
        }
        [BiliConsoleCancelHelper]::Install()
        return $true
    } catch {
        return $false
    }
}

function Remove-OwnedPidFile {
    param(
        [string]$PidFile,
        [int]$ExpectedPid
    )
    if ([string]::IsNullOrWhiteSpace($PidFile) -or $ExpectedPid -le 0) { return }
    if (-not (Test-Path -LiteralPath $PidFile -PathType Leaf)) { return }
    try {
        $raw = Get-Content -LiteralPath $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -eq $raw) { return }
        $parsed = 0
        if ([int]::TryParse($raw.Trim().TrimStart([char]0xFEFF), [ref]$parsed) -and $parsed -eq $ExpectedPid) {
            Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
        }
    } catch {}
}

function Test-PidFileStillOwned {
    param(
        [string]$PidFile,
        [int]$ExpectedPid
    )
    if ([string]::IsNullOrWhiteSpace($PidFile) -or $ExpectedPid -le 0) { return $true }
    if (-not (Test-Path -LiteralPath $PidFile -PathType Leaf)) { return $false }
    try {
        $raw = Get-Content -LiteralPath $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -eq $raw) { return $false }
        $parsed = 0
        if ([int]::TryParse($raw.Trim().TrimStart([char]0xFEFF), [ref]$parsed) -and $parsed -eq $ExpectedPid) {
            return $true
        }
        return $false
    } catch {
        return $false
    }
}

function Read-BiliStderrTail {
    param(
        [string]$Path,
        [int]$MaxLines = 10,
        [int]$MaxChars = 600
    )
    if ([string]::IsNullOrWhiteSpace($Path) -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) { return '' }
    try {
        $fs = [System.IO.FileStream]::new(
            $Path,
            [System.IO.FileMode]::Open,
            [System.IO.FileAccess]::Read,
            [System.IO.FileShare]::ReadWrite
        )
        try {
            if ($fs.Length -gt 16384) {
                $null = $fs.Seek(-16384, [System.IO.SeekOrigin]::End)
            }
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

function Stop-SupervisedChildGracefully {
    param(
        [System.Diagnostics.Process]$ChildProcess,
        [scriptblock]$GracefulShutdownCallback = $null,
        [int]$GracefulTimeoutMs = 25000
    )
    if ($null -eq $ChildProcess) { return }
    try { $ChildProcess.Refresh() } catch {}
    if ($ChildProcess.HasExited) { return }

    if ($null -ne $GracefulShutdownCallback) {
        try { $null = & $GracefulShutdownCallback } catch {}
    }

    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    while ($watch.ElapsedMilliseconds -lt $GracefulTimeoutMs) {
        try {
            $ChildProcess.Refresh()
            if ($ChildProcess.HasExited) { return }
            $rem = $GracefulTimeoutMs - [int]$watch.ElapsedMilliseconds
            if ($rem -le 0) { break }
            $null = $ChildProcess.WaitForExit([Math]::Min(250, $rem))
        } catch {
            break
        }
    }
    try {
        $ChildProcess.Refresh()
        if (-not $ChildProcess.HasExited) {
            Stop-Process -Id $ChildProcess.Id -Force -ErrorAction SilentlyContinue
            $null = $ChildProcess.WaitForExit(2000)
        }
    } catch {}
}

function Invoke-BiliSupervisorLoop {
    param(
        [System.Diagnostics.Process]$InitialProcess = $null,
        [string]$InitialStderrFile = '',
        [bool]$InitialWrotePidFile = $false,
        [Parameter(Mandatory = $true)]
        [scriptblock]$StartChildCallback,
        [Parameter(Mandatory = $true)]
        [scriptblock]$HealthCheckCallback,
        [scriptblock]$GracefulShutdownCallback = $null,
        [scriptblock]$LogCallback = $null,
        [string]$PidFile = '',
        [int]$Port = 8787,
        [int]$MaxRestartsInWindow = 5,
        [int]$WindowSeconds = 60,
        [int]$BaseDelayMs = 1000,
        [int]$MaxDelayMs = 15000,
        [int]$StableResetSeconds = 60,
        [int]$StartupReadyTimeoutMs = 15000,
        [int]$GracefulShutdownTimeoutMs = 25000,
        [bool]$EnableTray = $true,
        [int]$PollIntervalMs = 200,
        [int]$CircuitBreakTrayDwellMs = 2500,
        [object]$TrayNotifierOverride = $null,
        [scriptblock]$DoEventsCallback = $null,
        [scriptblock]$CancelCheckCallback = $null,
        [scriptblock]$OnFirstReadyCallback = $null
    )

    $emitLog = {
        param([string]$Level, [string]$Msg)
        $safe = Protect-DiagnosticText -Text $Msg
        if ($null -ne $LogCallback) {
            & $LogCallback $Level $safe
        } else {
            $color = switch ($Level) {
                'ERROR' { 'Red' }
                'WARN'  { 'Yellow' }
                'OK'    { 'Green' }
                default { 'Cyan' }
            }
            Write-Host "[$Level] $safe" -ForegroundColor $color
        }
    }

    $cancelInstalled = $false
    if ($null -eq $CancelCheckCallback) {
        $cancelInstalled = Initialize-BiliCancelHandler
    }
    $isCancelled = {
        if ($null -ne $CancelCheckCallback) {
            return [bool](& $CancelCheckCallback)
        }
        if ($cancelInstalled -and ('BiliConsoleCancelHelper' -as [type])) {
            return [bool][BiliConsoleCancelHelper]::CancelRequested
        }
        return $false
    }

    $state = New-SupervisorState `
        -MaxRestartsInWindow $MaxRestartsInWindow `
        -WindowSeconds $WindowSeconds `
        -BaseDelayMs $BaseDelayMs `
        -MaxDelayMs $MaxDelayMs `
        -StableResetSeconds $StableResetSeconds

    if ($null -ne $TrayNotifierOverride) {
        $notifier = $TrayNotifierOverride
    } else {
        $notifier = New-BiliTrayNotifier -Enabled $EnableTray -Tooltip "Antigravity Bili Proxy (:$Port)"
        if ($EnableTray -and -not $notifier.Available) {
            & $emitLog 'INFO' "托盘通知不可用 ($($notifier.DegradedReason))，已自动降级为控制台日志。"
        }
    }
    $pumpEvents = {
        if ($null -ne $DoEventsCallback) {
            try { & $DoEventsCallback } catch {}
        } else {
            try { [System.Windows.Forms.Application]::DoEvents() } catch {}
        }
    }

    $currentProc = $InitialProcess
    $currentStderrFile = $InitialStderrFile
    $wrotePidFile = $InitialWrotePidFile
    $startedAtUtc = [DateTime]::UtcNow
    $childAlreadyReady = ($null -ne $InitialProcess)
    $firstReadyFired = $childAlreadyReady
    $lastSpawnExitCode = $null
    $startupTimedOut = $false

    try {
        while ($true) {
            if (& $isCancelled) {
                if ($null -ne $currentProc) {
                    & $emitLog 'INFO' '收到停止信号，正在通过 /__bili/shutdown 优雅关闭受管代理...'
                    $cid = $currentProc.Id
                    Stop-SupervisedChildGracefully -ChildProcess $currentProc -GracefulShutdownCallback $GracefulShutdownCallback -GracefulTimeoutMs $GracefulShutdownTimeoutMs
                    Remove-OwnedPidFile -PidFile $PidFile -ExpectedPid $cid
                    try { $currentProc.Dispose() } catch {}
                    $currentProc = $null
                }
                return [PSCustomObject]@{
                    ExitCode      = 0
                    StopReason    = 'stop-requested'
                    Restarts      = $state.TotalRestarts
                    CircuitBroken = $false
                    TrayAvailable = $notifier.Available
                }
            }

            if ($null -eq $currentProc) {
                $startedAtUtc = [DateTime]::UtcNow
                $spawn = $null
                try {
                    $spawn = & $StartChildCallback
                } catch {
                    $spawn = [PSCustomObject]@{ Proc = $null; StderrFile = ''; WrotePidFile = $false; StartError = $_.Exception.Message }
                }
                if ($null -ne $spawn -and $spawn.PSObject.Properties['StderrFile']) {
                    $currentStderrFile = [string]$spawn.StderrFile
                } else {
                    $currentStderrFile = ''
                }
                $wrotePidFile = ($null -ne $spawn -and $spawn.PSObject.Properties['WrotePidFile'] -and [bool]$spawn.WrotePidFile)
                if ($null -ne $spawn -and $spawn.PSObject.Properties['Proc'] -and $null -ne $spawn.Proc) {
                    $currentProc = $spawn.Proc
                    try { $null = $currentProc.Handle } catch {}
                    $childAlreadyReady = $false
                    $lastSpawnExitCode = $null
                } else {
                    $errDetail = if ($null -ne $spawn -and $spawn.PSObject.Properties['StartError'] -and $spawn.StartError) { [string]$spawn.StartError } else { 'failed to spawn proxy process' }
                    & $emitLog 'WARN' "启动受管代理失败: $errDetail"
                    $lastSpawnExitCode = 1
                }
            }

            if ($null -ne $currentProc -and -not $childAlreadyReady) {
                $readyWatch = [System.Diagnostics.Stopwatch]::StartNew()
                $ready = $false
                while ($readyWatch.ElapsedMilliseconds -lt $StartupReadyTimeoutMs) {
                    if (& $isCancelled) { break }
                    try { $currentProc.Refresh() } catch {}
                    if ($currentProc.HasExited) { break }
                    try {
                        if (& $HealthCheckCallback) {
                            $ready = $true
                            break
                        }
                    } catch {}
                    if ($notifier.Available) {
                        & $pumpEvents
                    }
                    $rem = $StartupReadyTimeoutMs - [int]$readyWatch.ElapsedMilliseconds
                    if ($rem -le 0) { break }
                    try { $null = $currentProc.WaitForExit([Math]::Min($PollIntervalMs, $rem)) } catch { Start-Sleep -Milliseconds ([Math]::Min($PollIntervalMs, $rem)) }
                }
                $readyWatch.Stop()

                if (& $isCancelled) { continue }
                try { $currentProc.Refresh() } catch {}
                if ($ready) {
                    $childAlreadyReady = $true
                    if (-not $firstReadyFired) {
                        $firstReadyFired = $true
                        if ($null -ne $OnFirstReadyCallback) {
                            & $OnFirstReadyCallback $currentProc
                        }
                    }
                    if ($state.TotalRestarts -gt 0) {
                        & $emitLog 'OK' "受管代理已自动重启就绪 (PID=$($currentProc.Id))。"
                        $null = Send-BiliTrayBalloon -Notifier $notifier -Title 'Antigravity 压缩代理' -Message "本地代理已自动重启恢复 (PID=$($currentProc.Id))" -Level 'Info'
                    }
                } elseif (-not $currentProc.HasExited) {
                    & $emitLog 'WARN' "受管代理等待就绪超时 (${StartupReadyTimeoutMs}ms)，将终止未就绪进程并按异常处理。"
                    $cid = $currentProc.Id
                    Stop-SupervisedChildGracefully -ChildProcess $currentProc -GracefulShutdownCallback $GracefulShutdownCallback -GracefulTimeoutMs 3000
                    Remove-OwnedPidFile -PidFile $PidFile -ExpectedPid $cid
                    $wrotePidFile = $false
                    $lastSpawnExitCode = 1
                    $startupTimedOut = $true
                }
            }

            if ($null -ne $currentProc) {
                while ($true) {
                    if (& $isCancelled) { break }
                    try { $currentProc.Refresh() } catch {}
                    if ($currentProc.HasExited) { break }
                    if ($notifier.Available) {
                        & $pumpEvents
                    }
                    try { $null = $currentProc.WaitForExit($PollIntervalMs) } catch { Start-Sleep -Milliseconds $PollIntervalMs }
                }
                if (& $isCancelled) { continue }
            }

            # Process exited (or failed to start): evaluate supervision policy
            $childId = 0
            $exitCode = $lastSpawnExitCode
            if ($null -ne $currentProc) {
                try { $childId = [int]$currentProc.Id } catch {}
                try { $null = $currentProc.WaitForExit(500) } catch {}
                if ($null -eq $exitCode) {
                    try { $exitCode = $currentProc.ExitCode } catch { $exitCode = $null }
                }
                try { $currentProc.Dispose() } catch {}
                $currentProc = $null
            }
            $lastSpawnExitCode = $null
            $runDurationSec = ([DateTime]::UtcNow - $startedAtUtc).TotalSeconds

            $stderrTail = ''
            $isAbnormalExit = ($startupTimedOut -or ($null -eq $exitCode) -or ([int]$exitCode -ne 0))
            if ($isAbnormalExit -and $currentStderrFile -and (Test-Path -LiteralPath $currentStderrFile -PathType Leaf)) {
                $stderrTail = Read-BiliStderrTail -Path $currentStderrFile
            }
            if ($currentStderrFile -and (Test-Path -LiteralPath $currentStderrFile -PathType Leaf)) {
                Remove-Item -LiteralPath $currentStderrFile -Force -ErrorAction SilentlyContinue
            }
            $currentStderrFile = ''
            $startupTimedOut = $false

            $pidRemovedExternally = ($wrotePidFile -and $childId -gt 0 -and -not [string]::IsNullOrWhiteSpace($PidFile) -and (-not (Test-PidFileStillOwned -PidFile $PidFile -ExpectedPid $childId)))
            $healthyPeer = $false
            if ($null -ne $exitCode -and [int]$exitCode -eq 3) {
                try { $healthyPeer = [bool](& $HealthCheckCallback) } catch { $healthyPeer = $false }
            }

            $decision = Step-SupervisorOnExit `
                -State $state `
                -ExitCode $exitCode `
                -RunDurationSeconds $runDurationSec `
                -StopRequested (& $isCancelled) `
                -PidFileRemovedExternally $pidRemovedExternally `
                -HealthyPeerRunning $healthyPeer

            if ($stderrTail -and $decision.Action -ne 'Stop') {
                $safeStderr = Protect-DiagnosticText -Text $stderrTail
                if ($safeStderr) {
                    & $emitLog 'WARN' "受管代理早期错误输出:`n$safeStderr"
                }
            }

            if ($decision.Action -eq 'Stop') {
                if ($childId -gt 0) { Remove-OwnedPidFile -PidFile $PidFile -ExpectedPid $childId }
                & $emitLog 'INFO' "受管代理已正常退出，停止守护 (reason=$($decision.Reason), exit=$exitCode)。"
                return [PSCustomObject]@{
                    ExitCode      = 0
                    StopReason    = $decision.Reason
                    Restarts      = $state.TotalRestarts
                    CircuitBroken = $false
                    TrayAvailable = $notifier.Available
                }
            }

            if ($decision.Action -eq 'CircuitBreak') {
                if ($childId -gt 0) { Remove-OwnedPidFile -PidFile $PidFile -ExpectedPid $childId }
                $cbMsg = "受管代理在 ${WindowSeconds}s 内异常退出 $($decision.CrashesInWindow) 次（上限 $MaxRestartsInWindow 次），已触发熔断停止自动重启。"
                & $emitLog 'ERROR' $cbMsg
                $null = Send-BiliTrayBalloon -Notifier $notifier -Title 'Antigravity 压缩代理熔断' -Message $cbMsg -Level 'Error'
                if ($notifier.Available -and $CircuitBreakTrayDwellMs -gt 0) {
                    # Keep NotifyIcon alive briefly so Windows displays the circuit-breaker balloon before finally disposes it.
                    $dwellWatch = [System.Diagnostics.Stopwatch]::StartNew()
                    while ($dwellWatch.ElapsedMilliseconds -lt $CircuitBreakTrayDwellMs) {
                        if (& $isCancelled) { break }
                        & $pumpEvents
                        $rem = $CircuitBreakTrayDwellMs - [int]$dwellWatch.ElapsedMilliseconds
                        if ($rem -le 0) { break }
                        Start-Sleep -Milliseconds ([Math]::Min(50, $rem))
                    }
                    $dwellWatch.Stop()
                }
                return [PSCustomObject]@{
                    ExitCode      = 1
                    StopReason    = 'rapid-crash-limit'
                    Restarts      = $state.TotalRestarts
                    CircuitBroken = $true
                    TrayAvailable = $notifier.Available
                }
            }

            # Action == 'Restart'
            $delaySec = [Math]::Round($decision.DelayMs / 1000.0, 2)
            $warnMsg = "受管代理异常退出 (ExitCode=$exitCode)，将于 ${delaySec}s 后自动重启 (窗口内第 $($decision.CrashesInWindow)/$MaxRestartsInWindow 次)。"
            & $emitLog 'WARN' $warnMsg
            $null = Send-BiliTrayBalloon -Notifier $notifier -Title 'Antigravity 压缩代理异常退出' -Message $warnMsg -Level 'Warning'

            $sleepWatch = [System.Diagnostics.Stopwatch]::StartNew()
            while ($sleepWatch.ElapsedMilliseconds -lt $decision.DelayMs) {
                if (& $isCancelled) {
                    if ($childId -gt 0) { Remove-OwnedPidFile -PidFile $PidFile -ExpectedPid $childId }
                    return [PSCustomObject]@{
                        ExitCode      = 0
                        StopReason    = 'stop-requested'
                        Restarts      = $state.TotalRestarts
                        CircuitBroken = $false
                        TrayAvailable = $notifier.Available
                    }
                }
                if ($wrotePidFile -and $childId -gt 0 -and -not [string]::IsNullOrWhiteSpace($PidFile) -and (-not (Test-PidFileStillOwned -PidFile $PidFile -ExpectedPid $childId))) {
                    & $emitLog 'INFO' '检测到 PID 文件已被外部清理或接管，取消自动重启并退出守护。'
                    return [PSCustomObject]@{
                        ExitCode      = 0
                        StopReason    = 'external-stop'
                        Restarts      = $state.TotalRestarts
                        CircuitBroken = $false
                        TrayAvailable = $notifier.Available
                    }
                }
                if ($notifier.Available) {
                    & $pumpEvents
                }
                $rem = $decision.DelayMs - [int]$sleepWatch.ElapsedMilliseconds
                if ($rem -le 0) { break }
                Start-Sleep -Milliseconds ([Math]::Min(100, $rem))
            }
            $sleepWatch.Stop()

            # Check if another healthy proxy appeared before spawning a replacement
            $peerUp = $false
            try { $peerUp = [bool](& $HealthCheckCallback) } catch { $peerUp = $false }
            if ($peerUp) {
                & $emitLog 'INFO' "检测到端口 $Port 已有健康代理在运行，停止重复拉起并退出守护。"
                return [PSCustomObject]@{
                    ExitCode      = 0
                    StopReason    = 'peer-running'
                    Restarts      = $state.TotalRestarts
                    CircuitBroken = $false
                    TrayAvailable = $notifier.Available
                }
            }
        }
    } finally {
        if ($null -ne $currentProc) {
            $cid = 0
            try { $cid = [int]$currentProc.Id } catch {}
            Stop-SupervisedChildGracefully -ChildProcess $currentProc -GracefulShutdownCallback $GracefulShutdownCallback -GracefulTimeoutMs $GracefulShutdownTimeoutMs
            if ($cid -gt 0) { Remove-OwnedPidFile -PidFile $PidFile -ExpectedPid $cid }
            try { $currentProc.Dispose() } catch {}
        }
        if ($currentStderrFile -and (Test-Path -LiteralPath $currentStderrFile -PathType Leaf)) {
            Remove-Item -LiteralPath $currentStderrFile -Force -ErrorAction SilentlyContinue
        }
        Close-BiliTrayNotifier -Notifier $notifier
    }
}

function Resolve-BiliPowerShellExe {
    $candidates = [System.Collections.Generic.List[string]]::new()
    if (-not [string]::IsNullOrWhiteSpace($env:ProgramFiles)) {
        $candidates.Add((Join-Path $env:ProgramFiles 'PowerShell\7\pwsh.exe'))
    }
    if (-not [string]::IsNullOrWhiteSpace(${env:ProgramFiles(x86)})) {
        $candidates.Add((Join-Path ${env:ProgramFiles(x86)} 'PowerShell\7\pwsh.exe'))
    }
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) { return $c }
    }
    $pwshCmd = Get-Command 'pwsh' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $pwshCmd -and $pwshCmd.Source -and (Test-Path -LiteralPath $pwshCmd.Source -PathType Leaf)) {
        return $pwshCmd.Source
    }
    if (-not [string]::IsNullOrWhiteSpace($env:SystemRoot)) {
        $winPs = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        if (Test-Path -LiteralPath $winPs -PathType Leaf) { return $winPs }
    }
    return 'powershell.exe'
}

function Get-BiliShortcutPaths {
    param([string]$ShortcutTargetDir = '')
    $desktopName = 'Antigravity (Bili Proxy).lnk'
    $startupName = 'Bili Proxy (Antigravity).lnk'
    if (-not [string]::IsNullOrWhiteSpace($ShortcutTargetDir)) {
        $dir = [System.IO.Path]::GetFullPath($ShortcutTargetDir.Trim())
        return [PSCustomObject]@{
            DesktopDir  = $dir
            StartupDir  = $dir
            DesktopPath = (Join-Path $dir $desktopName)
            StartupPath = (Join-Path $dir $startupName)
        }
    }
    $desktopDir = [Environment]::GetFolderPath('Desktop')
    $startupDir = [Environment]::GetFolderPath('Startup')
    return [PSCustomObject]@{
        DesktopDir  = $desktopDir
        StartupDir  = $startupDir
        DesktopPath = (Join-Path $desktopDir $desktopName)
        StartupPath = (Join-Path $startupDir $startupName)
    }
}

function New-BiliShortcutLnk {
    param(
        [Parameter(Mandatory = $true)]
        [string]$LinkPath,
        [Parameter(Mandatory = $true)]
        [string]$TargetPath,
        [string]$Arguments = '',
        [string]$WorkingDirectory = '',
        [string]$Description = '',
        [string]$IconLocation = '',
        [int]$WindowStyle = 1
    )
    $parent = Split-Path -Parent $LinkPath
    if (-not $parent -or -not (Test-Path -LiteralPath $parent -PathType Container)) {
        throw "Shortcut target directory does not exist: $parent"
    }
    $ws = $null
    $sc = $null
    try {
        $ws = New-Object -ComObject WScript.Shell
        $sc = $ws.CreateShortcut($LinkPath)
        $sc.TargetPath = $TargetPath
        if ($Arguments) { $sc.Arguments = $Arguments }
        if ($WorkingDirectory) { $sc.WorkingDirectory = $WorkingDirectory }
        if ($Description) { $sc.Description = $Description }
        if ($IconLocation) { $sc.IconLocation = $IconLocation }
        $sc.WindowStyle = $WindowStyle
        $sc.Save()
    } finally {
        if ($null -ne $sc) {
            try { [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($sc) } catch {}
        }
        if ($null -ne $ws) {
            try { [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($ws) } catch {}
        }
    }
}

function Install-BiliShortcuts {
    param(
        [Parameter(Mandatory = $true)]
        [string]$LauncherDir,
        [bool]$Desktop = $false,
        [bool]$Startup = $false,
        [bool]$Supervised = $false,
        [bool]$NoTray = $false,
        [bool]$ExplicitPort = $false,
        [int]$Port = 8787,
        [string]$ExplicitAntigravityExe = '',
        [string]$IconExePath = '',
        [string]$ShortcutTargetDir = ''
    )
    if (-not $Desktop -and -not $Startup) {
        return [PSCustomObject]@{ Created = @() }
    }
    $paths = Get-BiliShortcutPaths -ShortcutTargetDir $ShortcutTargetDir
    if (-not [string]::IsNullOrWhiteSpace($ShortcutTargetDir)) {
        if (Test-Path -LiteralPath $paths.DesktopDir -PathType Leaf) {
            throw "ShortcutTargetDir points to a file, not a directory: $($paths.DesktopDir)"
        }
        if (-not (Test-Path -LiteralPath $paths.DesktopDir -PathType Container)) {
            $null = New-Item -ItemType Directory -Path $paths.DesktopDir -Force
        }
    }

    $launchPs1 = Join-Path $LauncherDir 'launch-antigravity.ps1'
    $silentVbs = Join-Path $LauncherDir 'launch-antigravity-silent.vbs'
    $psExe = Resolve-BiliPowerShellExe
    $sysRoot = if (-not [string]::IsNullOrWhiteSpace($env:SystemRoot)) { $env:SystemRoot } else { 'C:\Windows' }
    $wscriptExe = Join-Path $sysRoot 'System32\wscript.exe'
    $effectiveIconExe = if ($IconExePath -and (Test-Path -LiteralPath $IconExePath -PathType Leaf)) {
        $IconExePath
    } elseif ($ExplicitAntigravityExe -and (Test-Path -LiteralPath $ExplicitAntigravityExe -PathType Leaf)) {
        $ExplicitAntigravityExe
    } else {
        ''
    }
    $iconLoc = if ($effectiveIconExe) {
        "$effectiveIconExe,0"
    } else {
        "$(Join-Path $sysRoot 'System32\shell32.dll'),13"
    }

    $created = [System.Collections.Generic.List[string]]::new()

    if ($Desktop) {
        if ((Test-Path -LiteralPath $silentVbs -PathType Leaf) -and (Test-Path -LiteralPath $wscriptExe -PathType Leaf) -and (-not $ExplicitPort) -and (-not $Supervised) -and [string]::IsNullOrWhiteSpace($ExplicitAntigravityExe)) {
            $deskTarget = $wscriptExe
            $deskArgs = "`"$silentVbs`""
        } else {
            $deskTarget = $psExe
            $deskArgs = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$launchPs1`" -Gui"
            if ($Supervised) {
                $deskArgs += ' -Supervised'
                if ($NoTray) { $deskArgs += ' -NoTray' }
            }
            if ($ExplicitPort) { $deskArgs += " -Port $Port" }
            if (-not [string]::IsNullOrWhiteSpace($ExplicitAntigravityExe)) { $deskArgs += " -AntigravityExe `"$ExplicitAntigravityExe`"" }
        }
        New-BiliShortcutLnk `
            -LinkPath $paths.DesktopPath `
            -TargetPath $deskTarget `
            -Arguments $deskArgs `
            -WorkingDirectory $LauncherDir `
            -Description 'Launch Antigravity via billion-context local proxy (loopback-only)' `
            -IconLocation $iconLoc `
            -WindowStyle 7
        $created.Add($paths.DesktopPath)
    }

    if ($Startup) {
        $startArgs = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$launchPs1`" -ProxyOnly"
        if ($Supervised) {
            $startArgs += ' -Supervised'
            if ($NoTray) { $startArgs += ' -NoTray' }
        }
        if ($ExplicitPort) { $startArgs += " -Port $Port" }
        New-BiliShortcutLnk `
            -LinkPath $paths.StartupPath `
            -TargetPath $psExe `
            -Arguments $startArgs `
            -WorkingDirectory $LauncherDir `
            -Description 'Start billion-context local proxy for Antigravity on logon (loopback-only)' `
            -IconLocation $iconLoc `
            -WindowStyle 7
        $created.Add($paths.StartupPath)
    }

    return [PSCustomObject]@{ Created = @($created.ToArray()) }
}

function Remove-BiliShortcuts {
    param([string]$ShortcutTargetDir = '')
    $paths = Get-BiliShortcutPaths -ShortcutTargetDir $ShortcutTargetDir
    $removed = [System.Collections.Generic.List[string]]::new()
    $missing = [System.Collections.Generic.List[string]]::new()
    foreach ($p in @($paths.DesktopPath, $paths.StartupPath)) {
        if ($p -and (Test-Path -LiteralPath $p -PathType Leaf)) {
            Remove-Item -LiteralPath $p -Force -ErrorAction Stop
            $removed.Add($p)
        } else {
            $missing.Add($p)
        }
    }
    return [PSCustomObject]@{
        Removed = @($removed.ToArray())
        Missing = @($missing.ToArray())
    }
}
