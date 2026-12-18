param(
    [switch]$Restart,
    [switch]$ProxyOnly,
    [switch]$RestartProxy,
    [switch]$ReloadConfig,
    [switch]$ForceRestart,
    [int]$IdleWaitTimeoutSec = 60,
    [switch]$Gui,
    [int]$Port = 8787,
    [string]$AntigravityExe = '',
    [switch]$Diagnose,
    [switch]$Supervised,
    [switch]$NoTray,
    [switch]$InstallDesktopShortcut,
    [switch]$InstallStartupShortcut,
    [switch]$RemoveShortcuts,
    [string]$ShortcutTargetDir = ''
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
$script:SupervisorMutex = $null
$script:SupervisorMutexAcquired = $false

function Get-LauncherMutexName {
    param([int]$TargetPort)
    return "Local\BiliAntigravityLauncher_$TargetPort"
}

function Get-SupervisorMutexName {
    param([int]$TargetPort)
    return "Local\BiliAntigravitySupervisor_$TargetPort"
}

function Enter-SupervisorMutex {
    param(
        [int]$TargetPort,
        [int]$WaitMs = 200
    )
    $mutexName = Get-SupervisorMutexName -TargetPort $TargetPort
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
        $script:SupervisorMutex = $mutex
        $script:SupervisorMutexAcquired = $true
        return $true
    }
    try { $mutex.Dispose() } catch {}
    return $false
}

function Exit-SupervisorMutex {
    if ($null -ne $script:SupervisorMutex) {
        if ($script:SupervisorMutexAcquired) {
            try { $script:SupervisorMutex.ReleaseMutex() } catch {}
            $script:SupervisorMutexAcquired = $false
        }
        try { $script:SupervisorMutex.Dispose() } catch {}
        $script:SupervisorMutex = $null
    }
}

function Enter-LauncherMutex {
    param(
        [int]$TargetPort,
        [int]$WaitMs = 500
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
    if (Get-Command Exit-SupervisorMutex -ErrorAction SilentlyContinue) {
        Exit-SupervisorMutex
    }
    Write-Host "[ERROR] $Message" -ForegroundColor Red
    if ($Gui) {
        $null = Show-GuiMessage -Message $Message -Buttons 16
    }
    exit 1
}

$LauncherDir  = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoDir      = Join-Path $LauncherDir 'billion-context-patched'
$CommonScript = Join-Path $RepoDir 'scripts\bili-launcher-common.ps1'
if (-not (Test-Path -LiteralPath $CommonScript -PathType Leaf)) {
    Fail-Exit "未找到公共启动器脚本: $CommonScript"
}
. $CommonScript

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
$ShutdownUrl     = "http://${UrlHost}:$Port/__bili/shutdown"
$DashboardUrl    = "http://${UrlHost}:$Port/__bili/"
$CloudCodeUrl    = "http://${UrlHost}:$Port/bili/https://daily-cloudcode-pa.googleapis.com"

function Get-AntigravityExeFromUninstallEntry {
    param(
        [string]$DisplayName = '',
        [string]$InstallLocation = '',
        [string]$DisplayIcon = '',
        [string]$UninstallString = ''
    )
    $isMatch = ($DisplayName -and $DisplayName -match '(?i)antigravity') -or
               ($InstallLocation -and $InstallLocation -match '(?i)antigravity') -or
               ($DisplayIcon -and $DisplayIcon -match '(?i)antigravity')
    if (-not $isMatch) { return $null }

    $candidates = [System.Collections.Generic.List[string]]::new()
    if (-not [string]::IsNullOrWhiteSpace($DisplayIcon)) {
        $iconRaw = $DisplayIcon.Trim()
        if ($iconRaw -match '^"([^"]+)"') {
            $iconRaw = $Matches[1]
        } else {
            $commaIdx = $iconRaw.LastIndexOf(',')
            if ($commaIdx -gt 0) { $iconRaw = $iconRaw.Substring(0, $commaIdx) }
        }
        $iconRaw = $iconRaw.Trim().Trim('"')
        if ($iconRaw -and $iconRaw -match '(?i)Antigravity\.exe$') {
            $candidates.Add($iconRaw)
        }
    }
    if (-not [string]::IsNullOrWhiteSpace($InstallLocation)) {
        $loc = $InstallLocation.Trim().Trim('"')
        if ($loc) {
            $candidates.Add((Join-Path $loc 'Antigravity.exe'))
        }
    }
    if (-not [string]::IsNullOrWhiteSpace($UninstallString)) {
        $uninst = $UninstallString.Trim()
        if ($uninst -match '^"([^"]+)"') {
            $uDir = Split-Path -Parent $Matches[1]
            if ($uDir) { $candidates.Add((Join-Path $uDir 'Antigravity.exe')) }
        }
    }
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) {
            return $c
        }
    }
    return $null
}

function Resolve-AntigravityExePath {
    param(
        [string]$ExplicitPath = ''
    )
    if (-not [string]::IsNullOrWhiteSpace($ExplicitPath)) {
        $trimmed = $ExplicitPath.Trim().Trim('"')
        if (Test-Path -LiteralPath $trimmed -PathType Leaf) {
            return $trimmed
        }
        return $null
    }

    try {
        foreach ($p in @(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue)) {
            $pPath = ''
            try {
                if ($p.PSObject.Properties['Path'] -and $p.Path) { $pPath = [string]$p.Path }
            } catch {}
            if ($pPath -and (Test-Path -LiteralPath $pPath -PathType Leaf)) {
                return $pPath
            }
        }
    } catch {}

    if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        $localCandidate = Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe'
        if (Test-Path -LiteralPath $localCandidate -PathType Leaf) {
            return $localCandidate
        }
    }

    foreach ($pfRoot in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {
        if ([string]::IsNullOrWhiteSpace($pfRoot)) { continue }
        $pfCandidate = Join-Path $pfRoot 'Antigravity\Antigravity.exe'
        if (Test-Path -LiteralPath $pfCandidate -PathType Leaf) {
            return $pfCandidate
        }
    }

    try {
        $hkcuEntries = @(Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue)
        foreach ($entry in $hkcuEntries) {
            $found = Get-AntigravityExeFromUninstallEntry `
                -DisplayName ([string]$entry.DisplayName) `
                -InstallLocation ([string]$entry.InstallLocation) `
                -DisplayIcon ([string]$entry.DisplayIcon) `
                -UninstallString ([string]$entry.UninstallString)
            if ($found) { return $found }
        }
    } catch {}

    try {
        $baseKey = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
            [Microsoft.Win32.RegistryHive]::LocalMachine,
            [Microsoft.Win32.RegistryView]::Default
        )
        try {
            foreach ($subPath in @(
                'SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
                'SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
            )) {
                $uninstKey = $baseKey.OpenSubKey($subPath, $false)
                if ($null -eq $uninstKey) { continue }
                try {
                    foreach ($childName in @($uninstKey.GetSubKeyNames())) {
                        $childKey = $uninstKey.OpenSubKey($childName, $false)
                        if ($null -eq $childKey) { continue }
                        try {
                            $found = Get-AntigravityExeFromUninstallEntry `
                                -DisplayName ([string]$childKey.GetValue('DisplayName', '')) `
                                -InstallLocation ([string]$childKey.GetValue('InstallLocation', '')) `
                                -DisplayIcon ([string]$childKey.GetValue('DisplayIcon', '')) `
                                -UninstallString ([string]$childKey.GetValue('UninstallString', ''))
                            if ($found) { return $found }
                        } finally {
                            $childKey.Dispose()
                        }
                    }
                } finally {
                    $uninstKey.Dispose()
                }
            }
        } finally {
            $baseKey.Dispose()
        }
    } catch {}

    return $null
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

function Show-GuiWaitNotice {
    param(
        [object]$State,
        [string]$Message
    )
    try {
        if ($null -eq $State) {
            Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
            Add-Type -AssemblyName System.Drawing -ErrorAction Stop
            $form = New-Object System.Windows.Forms.Form
            $form.Text = 'Antigravity (压缩代理)'
            $form.Width = 420
            $form.Height = 115
            $form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedToolWindow
            $form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
            $form.ControlBox = $false
            $form.ShowInTaskbar = $false
            $form.TopMost = $true

            $label = New-Object System.Windows.Forms.Label
            $label.Dock = [System.Windows.Forms.DockStyle]::Fill
            $label.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
            $label.Padding = New-Object System.Windows.Forms.Padding(12)
            $label.Text = $Message
            $form.Controls.Add($label)
            $form.Show()
            $form.Refresh()
            [System.Windows.Forms.Application]::DoEvents()
            return [PSCustomObject]@{ Form = $form; Label = $label }
        }
        if ($null -ne $State.Label) {
            $State.Label.Text = $Message
        }
        if ($null -ne $State.Form -and -not $State.Form.IsDisposed) {
            $State.Form.Refresh()
            [System.Windows.Forms.Application]::DoEvents()
        }
        return $State
    } catch {
        return $State
    }
}

function Close-GuiWaitNotice {
    param([object]$State)
    if ($null -eq $State) { return }
    try {
        if ($State.PSObject.Properties['Form'] -and $null -ne $State.Form -and -not $State.Form.IsDisposed) {
            $State.Form.Close()
            $State.Form.Dispose()
        }
    } catch {}
}

function Wait-ProxyIdle {
    param(
        [int]$TimeoutSec = 60,
        [int]$PollIntervalMs = 500,
        [int]$GuiNoticeDelayMs = 2000
    )
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    $timeoutMs = [Math]::Max(0, $TimeoutSec) * 1000
    $lastInFlight = $null
    $guiNoticeState = $null
    $hasShowNotice = ($null -ne (Get-Command Show-GuiWaitNotice -ErrorAction SilentlyContinue))
    $hasCloseNotice = ($null -ne (Get-Command Close-GuiWaitNotice -ErrorAction SilentlyContinue))
    try {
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
            if ($Gui -and $hasShowNotice -and $watch.ElapsedMilliseconds -ge $GuiNoticeDelayMs) {
                $elapsedSec = [Math]::Max(1, [int][Math]::Floor($watch.ElapsedMilliseconds / 1000))
                $inFlightText = if ($null -ne $lastInFlight) { "当前仍有 $lastInFlight 个在途请求" } else { "正在确认代理空闲状态" }
                $noticeMsg = "正在等待本地压缩代理排空（${inFlightText}，已等待 ${elapsedSec}s）...`n请稍候，会话完成后将自动继续。"
                $guiNoticeState = Show-GuiWaitNotice -State $guiNoticeState -Message $noticeMsg
            }
            $remaining = $timeoutMs - $watch.ElapsedMilliseconds
            if ($remaining -le 0) { break }
            Start-Sleep -Milliseconds ([Math]::Min([long]$PollIntervalMs, $remaining))
        } while ($watch.ElapsedMilliseconds -lt $timeoutMs)
        return [PSCustomObject]@{ Idle = $false; InFlight = $lastInFlight; Unknown = ($null -eq $lastInFlight); WaitedMs = $watch.ElapsedMilliseconds }
    } finally {
        if ($hasCloseNotice) {
            Close-GuiWaitNotice -State $guiNoticeState
        }
    }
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
        $healthEpoch = $null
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
            $rawEpoch = if ($Health -is [System.Collections.IDictionary]) {
                $Health['configEpoch']
            } elseif ($Health.PSObject.Properties['configEpoch']) {
                $Health.configEpoch
            } else {
                $null
            }
            if ($null -ne $rawEpoch) {
                $trimmedEpoch = ([string]$rawEpoch).Trim().ToLowerInvariant()
                if ($trimmedEpoch.Length -gt 0) {
                    $healthEpoch = $trimmedEpoch
                }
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
            if ($null -ne $healthEpoch) {
                $rawCfg = [System.IO.File]::ReadAllText($ConfigFile, [System.Text.Encoding]::UTF8)
                if ($rawCfg.Length -gt 0 -and $rawCfg[0] -eq [char]0xFEFF) {
                    $rawCfg = $rawCfg.Substring(1)
                }
                $cfgBytes = [System.Text.UTF8Encoding]::new($false).GetBytes($rawCfg)
                $sha = [System.Security.Cryptography.SHA256]::Create()
                try {
                    $diskEpoch = [System.BitConverter]::ToString($sha.ComputeHash($cfgBytes)).Replace('-', '').ToLowerInvariant()
                } finally {
                    $sha.Dispose()
                }
                if ($diskEpoch -ne $healthEpoch) {
                    $reasons.Add('bili-antigravity.json')
                }
            } else {
                $cfgWriteUtc = (Get-Item $ConfigFile).LastWriteTimeUtc
                if ($cfgWriteUtc -gt $startUtc) {
                    $coveredByHotReload = ($null -ne $reloadedUtc) -and ($reloadedUtc.AddSeconds(2) -ge $cfgWriteUtc)
                    if (-not $coveredByHotReload) {
                        $reasons.Add('bili-antigravity.json')
                    }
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
        $cimFn = Get-Item -Path 'Function:\Get-CimInstance' -ErrorAction SilentlyContinue
        $isCimMocked = ($null -ne $cimFn -and [string]::IsNullOrEmpty($cimFn.ModuleName))
        $normalizedLauncherDir = ''
        if ($LauncherDir) {
            try { $normalizedLauncherDir = [System.IO.Path]::GetFullPath($LauncherDir).TrimEnd('\', '/').ToLowerInvariant() } catch {}
        }
        $lingering = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
            Where-Object {
                if (-not ($_.CommandLine -and $_.CommandLine -like '*billion-context-patched*dist*index.js*')) {
                    return $false
                }
                if (-not $isCimMocked -and $normalizedLauncherDir) {
                    $normCmd = ([string]$_.CommandLine).Replace('/', '\').ToLowerInvariant()
                    return $normCmd.Contains("$normalizedLauncherDir\billion-context-patched")
                }
                return $true
            })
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
        return ((($flags -band 0x2000) -ne 0) -or (($flags -band 0x1000) -eq 0))
    } catch {
        return $false
    }
}

function Get-ParentProcessName {
    try {
        $cur = Get-Process -Id $PID -ErrorAction SilentlyContinue
        if ($cur -and $cur.PSObject.Properties['Parent'] -and $null -ne $cur.Parent -and $cur.Parent.ProcessName) {
            return [string]$cur.Parent.ProcessName
        }
    } catch {}
    try {
        $cimSelf = Get-CimInstance Win32_Process -Filter "ProcessId=$PID" -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($cimSelf -and $cimSelf.ParentProcessId) {
            $ppid = [int]$cimSelf.ParentProcessId
            if ($ppid -gt 0) {
                $parentProc = Get-Process -Id $ppid -ErrorAction SilentlyContinue
                if ($parentProc -and $parentProc.ProcessName) {
                    return [string]$parentProc.ProcessName
                }
            }
        }
    } catch {}
    return ''
}

function Test-SkipJobProbeForDesktopGui {
    if (-not $Gui) { return $false }
    if (-not [string]::IsNullOrEmpty($env:BILI_FORCE_DETACHED_LAUNCH)) { return $false }
    $parentName = (Get-ParentProcessName).Trim().ToLowerInvariant()
    return ($parentName -in @('wscript', 'explorer', 'startmenuexperiencehost', 'searchhost', 'shellexperiencehost'))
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
    $nodeArgs = @($EntryJs, 'start', '--host', $BindHost, '--port', "$Port", '--config', $ConfigFile, '--no-auto-update')

    $prevAcpAutoUpdate = $env:ACP_AUTO_UPDATE
    $prevBiliAutoUpdate = $env:BILI_AUTO_UPDATE
    $proc = $null
    $earlyDetachedExit = $null
    try {
        $env:ACP_AUTO_UPDATE = '0'
        $env:BILI_AUTO_UPDATE = '0'
        $shouldDetach = $false
        if (-not (Test-SkipJobProbeForDesktopGui)) {
            $shouldDetach = Test-ShouldLaunchDetached
        }
        if ($shouldDetach) {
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
            $proc = Start-Process -FilePath $nodeExe `
                -ArgumentList "`"$EntryJs`" start --host $BindHost --port $Port --config `"$ConfigFile`" --no-auto-update" `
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

function Invoke-ProxyGracefulShutdown {
    try {
        $iwrParams = @{
            Uri             = $ShutdownUrl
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
        return ($null -ne $resp -and $resp.StatusCode -ge 200 -and $resp.StatusCode -lt 300)
    } catch {
        return $false
    }
}

function Start-SupervisedProxyChild {
    $tempDir = [System.IO.Path]::GetTempPath()
    $tok = [guid]::NewGuid().ToString('N').Substring(0, 8)
    $startupErrFile = Join-Path $tempDir "bili-proxy-startup-$Port-$PID-$tok.err.log"
    if (Test-Path -LiteralPath $startupErrFile) {
        Remove-Item -LiteralPath $startupErrFile -Force -ErrorAction SilentlyContinue
    }

    $nodeCmd = Get-Command 'node' -ErrorAction SilentlyContinue | Select-Object -First 1
    $nodeExe = if ($nodeCmd -and $nodeCmd.Source) { $nodeCmd.Source } else { 'node' }

    $prevAcpAutoUpdate = $env:ACP_AUTO_UPDATE
    $prevBiliAutoUpdate = $env:BILI_AUTO_UPDATE
    $proc = $null
    $startErr = $null
    try {
        $env:ACP_AUTO_UPDATE = '0'
        $env:BILI_AUTO_UPDATE = '0'
        $proc = Start-Process -FilePath $nodeExe `
            -ArgumentList "`"$EntryJs`" start --host $BindHost --port $Port --config `"$ConfigFile`" --no-auto-update" `
            -WorkingDirectory $RepoDir `
            -WindowStyle Hidden `
            -RedirectStandardError $startupErrFile `
            -PassThru
    } catch {
        $startErr = $_.Exception.Message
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

    if ($null -eq $proc) {
        if (Test-Path -LiteralPath $startupErrFile) {
            Remove-Item -LiteralPath $startupErrFile -Force -ErrorAction SilentlyContinue
        }
        return [PSCustomObject]@{
            Proc         = $null
            StderrFile   = ''
            WrotePidFile = $false
            StartError   = $(if ($startErr) { $startErr } else { 'failed to launch node proxy' })
        }
    }

    try { $null = $proc.Handle } catch {}
    $wrotePid = $false
    try {
        [System.IO.File]::WriteAllText($PidFile, "$($proc.Id)`n", [System.Text.UTF8Encoding]::new($false))
        $wrotePid = $true
    } catch {}

    return [PSCustomObject]@{
        Proc         = $proc
        StderrFile   = $startupErrFile
        WrotePidFile = $wrotePid
        StartError   = $null
    }
}

function Initialize-BiliDesktopLauncher {
    if ('BiliDesktopLauncher' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public sealed class BiliDesktopProcess : IDisposable {
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    private IntPtr _hProcess;
    private int _exitCode;
    private bool _hasExitCode;

    public int Id { get; private set; }
    public int ExitCode { get { return _exitCode; } }

    public BiliDesktopProcess(IntPtr hProcess, int pid) {
        _hProcess = hProcess;
        Id = pid;
    }

    public bool WaitForExit(int timeoutMs) {
        if (_hProcess == IntPtr.Zero) return _hasExitCode;
        uint wait = timeoutMs < 0 ? 0xFFFFFFFFu : (uint)timeoutMs;
        if (WaitForSingleObject(_hProcess, wait) == 0u) {
            uint code;
            if (GetExitCodeProcess(_hProcess, out code)) {
                _exitCode = unchecked((int)code);
                _hasExitCode = true;
            }
            return true;
        }
        return false;
    }

    public void Dispose() {
        if (_hProcess != IntPtr.Zero) {
            CloseHandle(_hProcess);
            _hProcess = IntPtr.Zero;
        }
    }
}

public static class BiliDesktopLauncher {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessW(
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    public static BiliDesktopProcess Start(string fileName, string arguments, string workingDirectory, string cloudCodeUrl) {
        if (string.IsNullOrEmpty(fileName)) {
            throw new ArgumentException("fileName is required", "fileName");
        }
        string fullFileName = Path.GetFullPath(fileName);

        var envMap = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (System.Collections.DictionaryEntry de in Environment.GetEnvironmentVariables()) {
            string k = de.Key == null ? null : de.Key.ToString();
            if (string.IsNullOrEmpty(k)) continue;
            envMap[k] = de.Value == null ? "" : de.Value.ToString();
        }
        envMap["CLOUD_CODE_URL"] = cloudCodeUrl ?? "";

        var sbEnv = new StringBuilder();
        foreach (var kv in envMap) {
            sbEnv.Append(kv.Key).Append('=').Append(kv.Value).Append('\0');
        }
        sbEnv.Append('\0');

        string ext = Path.GetExtension(fullFileName) ?? "";
        bool isBatch = ext.Equals(".cmd", StringComparison.OrdinalIgnoreCase)
            || ext.Equals(".bat", StringComparison.OrdinalIgnoreCase);

        string appName;
        string cmdText;
        if (isBatch) {
            string comSpec = Environment.GetEnvironmentVariable("ComSpec");
            if (string.IsNullOrEmpty(comSpec) || !File.Exists(comSpec)) {
                comSpec = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "cmd.exe");
            }
            appName = comSpec;
            string inner = "\"" + fullFileName + "\"" + (string.IsNullOrEmpty(arguments) ? "" : (" " + arguments));
            cmdText = "\"" + comSpec + "\" /d /s /c \"" + inner + "\"";
        } else {
            appName = fullFileName;
            cmdText = "\"" + fullFileName + "\"" + (string.IsNullOrEmpty(arguments) ? "" : (" " + arguments));
        }

        var si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        // .NET Core (pwsh) Process.Start still passes parent stdio pipes via STARTF_USESTDHANDLES even with
        // CreateNoWindow=true; calling CreateProcessW directly with bInheritHandles=false + CREATE_NO_WINDOW
        // keeps GUI apps (Antigravity.exe) at null stdio like Explorer and gives CUI/batch stubs a detached
        // headless console, preventing post-exit Electron EPIPE on both pwsh and Windows PowerShell.
        const uint flags = 0x00000400u | 0x08000000u; // CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW

        IntPtr envPtr = Marshal.StringToHGlobalUni(sbEnv.ToString());
        try {
            var cmdBuf = new StringBuilder(cmdText);
            PROCESS_INFORMATION pi;
            bool ok = CreateProcessW(
                appName,
                cmdBuf,
                IntPtr.Zero,
                IntPtr.Zero,
                false,
                flags,
                envPtr,
                string.IsNullOrEmpty(workingDirectory) ? null : workingDirectory,
                ref si,
                out pi);
            if (!ok) {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            CloseHandle(pi.hThread);
            return new BiliDesktopProcess(pi.hProcess, pi.dwProcessId);
        } finally {
            Marshal.FreeHGlobal(envPtr);
        }
    }
}
'@ -ErrorAction Stop
}

function Start-AntigravityDesktopProcess {
    # Launch Antigravity desktop with isolated process-scoped CLOUD_CODE_URL
    Write-Host "[2/2] 正在以隔离环境变量启动 Antigravity 桌面版..." -ForegroundColor Cyan
    Write-Host "      CLOUD_CODE_URL=$CloudCodeUrl" -ForegroundColor DarkGray

    $agyProc = $null
    try {
        Initialize-BiliDesktopLauncher
        $agyWorkDir = Split-Path -Parent $AntigravityExe
        $agyProc = [BiliDesktopLauncher]::Start(
            $AntigravityExe,
            '--remote-debugging-port=0',
            $agyWorkDir,
            $CloudCodeUrl
        )
    } catch {
        Fail-Exit "启动 Antigravity 失败: $($_.Exception.Message)"
    }
    if (-not $agyProc) {
        Fail-Exit "启动 Antigravity 失败。"
    }
    try {
        if ($env:BILI_SKIP_QUICK_EXIT_CHECK -ne '1') {
            $exitedQuickly = $false
            try { $exitedQuickly = $agyProc.WaitForExit(1000) } catch {}
            if ($exitedQuickly) {
                $agyExitCode = 0
                try { $agyExitCode = [int]$agyProc.ExitCode } catch {}
                if ($agyExitCode -ne 0) {
                    $aliveAgy = @(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue)
                    if ($aliveAgy.Count -eq 0) {
                        Fail-Exit "Antigravity 启动后立即异常退出 (ExitCode=$agyExitCode)，请检查安装目录或手动运行诊断: $AntigravityExe"
                    }
                }
            }
        }
    } finally {
        try { $agyProc.Dispose() } catch {}
    }

    Write-Host ""
    Write-Host "[OK] Antigravity 已通过 billion-context 压缩代理启动！" -ForegroundColor Green
    Write-Host "     实时监控面板 : $DashboardUrl" -ForegroundColor White
    Write-Host "     代理日志文件 : $LauncherDir\bili.log" -ForegroundColor White
    Write-Host "     切回官方直连 : 退出 Antigravity 后直接点原来的图标打开即可。" -ForegroundColor DarkGray
}

# Opt-in pure .lnk shortcut management (zero Windows registry / global env mutation)
if ($InstallDesktopShortcut -or $InstallStartupShortcut -or $RemoveShortcuts) {
    if ($RemoveShortcuts -and ($InstallDesktopShortcut -or $InstallStartupShortcut)) {
        Fail-Exit "参数冲突：-RemoveShortcuts 不能与 -InstallDesktopShortcut 或 -InstallStartupShortcut 同时使用。"
    }
    if ($RemoveShortcuts) {
        try {
            $rmRes = Remove-BiliShortcuts -ShortcutTargetDir $ShortcutTargetDir
            if ($rmRes.Removed.Count -gt 0) {
                foreach ($p in $rmRes.Removed) {
                    Write-Host "[OK] 已移除快捷方式: $(Protect-DiagnosticText -Text $p)" -ForegroundColor Green
                }
            } else {
                Write-Host "[INFO] 未检测到已安装的 billion-context 快捷方式。" -ForegroundColor Cyan
            }
            exit 0
        } catch {
            Fail-Exit "移除快捷方式失败: $(Protect-DiagnosticText -Text $_.Exception.Message)"
        }
    } else {
        $explicitAgy = if (-not [string]::IsNullOrWhiteSpace($AntigravityExe)) { $AntigravityExe.Trim().Trim('"') } else { '' }
        $iconExe = Resolve-AntigravityExePath -ExplicitPath $explicitAgy
        if ($explicitAgy -and -not $iconExe) {
            Fail-Exit "指定的 -AntigravityExe 不存在: $(Protect-DiagnosticText -Text $explicitAgy)"
        }
        try {
            $instRes = Install-BiliShortcuts `
                -LauncherDir $LauncherDir `
                -Desktop $InstallDesktopShortcut.IsPresent `
                -Startup $InstallStartupShortcut.IsPresent `
                -Supervised $Supervised.IsPresent `
                -NoTray $NoTray.IsPresent `
                -ExplicitPort $ExplicitPort `
                -Port $Port `
                -ExplicitAntigravityExe $explicitAgy `
                -IconExePath $(if ($iconExe) { $iconExe } else { '' }) `
                -ShortcutTargetDir $ShortcutTargetDir
            foreach ($p in $instRes.Created) {
                Write-Host "[OK] 已创建快捷方式: $(Protect-DiagnosticText -Text $p)" -ForegroundColor Green
            }
            Write-Host "[INFO] 仅创建用户目录 .lnk 快捷方式，未写入任何 Windows 注册表或全局环境变量。" -ForegroundColor DarkGray
            exit 0
        } catch {
            Fail-Exit "创建快捷方式失败: $(Protect-DiagnosticText -Text $_.Exception.Message)"
        }
    }
}

# Fast read-only offline diagnostics mode
if ($Diagnose) {
    $diagRes = Invoke-BiliDiagnose `
        -LauncherDir $LauncherDir `
        -RepoDir $RepoDir `
        -EntryJs $EntryJs `
        -ConfigFile $ConfigFile `
        -Port $Port `
        -ExplicitPort $ExplicitPort `
        -AntigravityExe $AntigravityExe `
        -ResolveAntigravityExe { param($p) Resolve-AntigravityExePath -ExplicitPath $p }
    foreach ($line in $diagRes.Lines) {
        $color = if ($line.StartsWith('[FAIL]')) {
            'Red'
        } elseif ($line.StartsWith('[WARN]')) {
            'Yellow'
        } elseif ($line.StartsWith('[PASS]')) {
            'Green'
        } else {
            'Cyan'
        }
        Write-Host $line -ForegroundColor $color
    }
    exit $diagRes.ExitCode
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

if ($Supervised -and -not (Enter-SupervisorMutex -TargetPort $Port)) {
    if ($ProxyOnly) {
        Exit-LauncherMutex
        $supBusyMsg = "检测到端口 $Port 已有另一个 -Supervised 守护进程正在运行，无需重复启动。"
        Write-Host "[WARN] $supBusyMsg" -ForegroundColor Yellow
        if ($Gui) {
            $null = Show-GuiMessage -Message $supBusyMsg -Buttons 0
            exit 0
        }
        exit 2
    }
    Write-Host "[INFO] 检测到端口 $Port 已有另一个 -Supervised 守护进程在运行，将复用现有守护进程并继续启动 Antigravity 桌面版。" -ForegroundColor Cyan
    $Supervised = $false
}

try {
if (-not (Test-Path $EntryJs)) {
    $needsRootInstall = -not (Test-Path -LiteralPath (Join-Path $RepoDir 'node_modules') -PathType Container)
    $needsKernelInstall = -not (Test-Path -LiteralPath (Join-Path $RepoDir 'kernel\node_modules') -PathType Container)
    if ($needsRootInstall -or $needsKernelInstall) {
        Fail-Exit "未找到编译产物: $EntryJs`n首次使用请先在 $RepoDir 依次运行：`n  npm install && npm --prefix kernel install && npm run build"
    }
    Fail-Exit "未找到编译产物: $EntryJs`n请先在 $RepoDir 运行 npm run build（若依赖未装，先运行 npm install && npm --prefix kernel install）。"
}

if (-not $ProxyOnly) {
    $resolvedAgyExe = Resolve-AntigravityExePath -ExplicitPath $AntigravityExe
    if (-not $resolvedAgyExe) {
        $hintPath = if (-not [string]::IsNullOrWhiteSpace($AntigravityExe)) { $AntigravityExe } else { Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe' }
        Fail-Exit "未找到 Antigravity.exe: $hintPath（可用 -AntigravityExe <路径> 手动指定）"
    }
    $AntigravityExe = $resolvedAgyExe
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
    for ($c = 0; $c -lt 20; $c++) {
        $leftSoft = @(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue) + @(Get-AntigravityLanguageServerProcesses)
        if ($leftSoft.Count -eq 0) { break }
        Start-Sleep -Milliseconds 100
    }
    $stillAgy = @(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue)
    if ($stillAgy.Count -gt 0) {
        $stillAgy | Stop-Process -Force -ErrorAction SilentlyContinue
    }
    foreach ($lsProc in @(Get-AntigravityLanguageServerProcesses)) {
        Stop-Process -Id $lsProc.Id -Force -ErrorAction SilentlyContinue
    }

    for ($w = 0; $w -lt 50; $w++) {
        $left = @(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue) + @(Get-AntigravityLanguageServerProcesses)
        if ($left.Count -eq 0) { break }
        Start-Sleep -Milliseconds 100
    }
    $leftAgy = @(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue)
    $leftLs = @(Get-AntigravityLanguageServerProcesses)
    $agyRunning = (($leftAgy.Count + $leftLs.Count) -gt 0)
    if ($agyRunning) {
        Fail-Exit "已有 Antigravity 进程未能彻底退出 (Antigravity=$($leftAgy.Count), language_server=$($leftLs.Count))，已中止启动以避免复用旧进程。请手动结束残留进程后重试。"
    }
}

# 2. Start, reuse, hot-reload, or cleanly restart patched bili proxy (staleness check + anti-split-brain)
$healthInfo = Get-ProxyHealth
$needStartProxy = $false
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
        if ($ProxyOnly -and -not $RestartProxy -and -not $Supervised) {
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
        $needStartProxy = $true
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
    $needStartProxy = $true
}

if ($Supervised) {
    $attachedProc = $null
    $attachedHasPidFile = $false
    if (-not $needStartProxy) {
        $attachedProc = Get-ActiveProxyProcess
        if ($null -eq $attachedProc) {
            Write-Host "[WARN] 本地代理已在 ${UrlHost}:$Port 运行，但无法获取其进程句柄进行守护，已跳过重复启动。" -ForegroundColor Yellow
            if (-not $ProxyOnly) {
                Start-AntigravityDesktopProcess
            }
            exit 0
        }
        try { $null = $attachedProc.Handle } catch {}
        $attachedHasPidFile = (Test-Path -LiteralPath $PidFile -PathType Leaf) -and (Test-PidFileStillOwned -PidFile $PidFile -ExpectedPid $attachedProc.Id)
        Exit-LauncherMutex
        if (-not $ProxyOnly) {
            Start-AntigravityDesktopProcess
        }
        Write-Host "[INFO] 已附着守护现有本地代理 (PID=$($attachedProc.Id)，按 Ctrl+C 或调用 /__bili/shutdown 优雅退出)..." -ForegroundColor Cyan
    } else {
        Write-Host "[INFO] 正在以守护模式 (-Supervised) 启动本地代理 (${UrlHost}:$Port，按 Ctrl+C 或调用 /__bili/shutdown 优雅退出)..." -ForegroundColor Cyan
    }

    $onFirstReady = {
        param($readyProc)
        Write-Host "[OK] 受管代理已就绪 (PID=$($readyProc.Id))，控制台: $DashboardUrl" -ForegroundColor Green
        Exit-LauncherMutex
        if (-not $ProxyOnly) {
            Start-AntigravityDesktopProcess
        }
    }

    $supResult = Invoke-BiliSupervisorLoop `
        -InitialProcess $attachedProc `
        -InitialWrotePidFile $attachedHasPidFile `
        -StartChildCallback { Start-SupervisedProxyChild } `
        -HealthCheckCallback { Test-ProxyHealthy } `
        -GracefulShutdownCallback { Invoke-ProxyGracefulShutdown } `
        -PidFile $PidFile `
        -Port $Port `
        -EnableTray (-not $NoTray.IsPresent) `
        -OnFirstReadyCallback $(if ($needStartProxy) { $onFirstReady } else { $null })

    exit $supResult.ExitCode
}

if ($needStartProxy) {
    Start-BiliProxy
}

if ($ProxyOnly) {
    Write-Host "[DONE] 仅启动代理模式完成。" -ForegroundColor Green
    exit 0
}

# 3. Launch Antigravity desktop with isolated CLOUD_CODE_URL
Start-AntigravityDesktopProcess
} finally {
    Exit-LauncherMutex
    Exit-SupervisorMutex
}
