# PowerShell 7 on the worker. The caller has verified ancestry on max3.
param(
    [ValidateSet('deploy','status')][string]$Verb,
    [string]$Commit,
    [string]$TestTask,
    [ValidateSet('direct','sole')][string]$Role = 'direct',
    [IO.Stream]$Payload,
    [string]$Digest
)
$ErrorActionPreference = 'Stop'
$root = "$env:USERPROFILE\praesidium\var"
$name = 'aspd'
if ($TestTask) {
    $root = "$env:USERPROFILE\praesidium-work\agent-spaces\$TestTask"
    $name = "aspd-$TestTask"
}
$ns = "$root\aspd"
$current = "$ns\current"
$socket = "$ns\run\aspd.sock"
$hrc = "$root\hrc-owner\hrc-runtime-current"
$keeper = "$hrc\bin\hrc-keeper.exe"
$register = "$hrc\keeper\register.ps1"

# Keeper registration persists across direct/sole switches. Bun ignores the
# kernel option, so include it even when first registering a direct release.
$kernelOption = if ($ns -ne "$env:USERPROFILE\praesidium\var\aspd") {
    ' --kernel-root "{0}\kernel"' -f $ns
} else { '' }

$configPath = "$ns\service\config.json"
$envPath = "$ns\service\aspd.env"
$pathKeys = 'ASP_HOME','ASP_AGENTS_ROOT','ASP_CLAUDE_PATH','ASP_CODEX_PATH','ASP_MUSE_PATH','ASP_PI_PATH'

function Write-AtomicText($Path, $Text) {
    $tmp = "$Path.$([guid]::NewGuid())"
    try {
        [IO.File]::WriteAllText($tmp,$Text,[Text.UTF8Encoding]::new($false))
        [IO.File]::Move($tmp,$Path,$true)
    } finally { [IO.File]::Delete($tmp) }
}

function Initialize-Environment {
    $config = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json -AsHashtable
    $config.env.ASP_AGENTS_ROOT = "$root\agents"
    $config.env.CLAUDE_CODE_GIT_BASH_PATH = "$env:ProgramFiles\Git\bin\bash.exe"
    $bins = foreach ($tool in 'claude','codex','muse','pi','bun','cargo','jq','git','pwsh','python3') {
        $exe = (Get-Command "$tool.exe" -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
        if ($tool -eq 'codex' -and !$exe) {
            # npm exposes .cmd and .ps1 shims. ASP_CODEX_PATH must point at
            # the native payload, including when deploying an older checkout.
            $vendor = 'node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe'
            $npm = (Get-Command codex.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
            $prefix = if ($npm) { Split-Path $npm } else { "$env:APPDATA\npm" }
            $exe = @("$env:USERPROFILE\.bun\bin\codex.exe","$prefix\$vendor") |
                Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
        }
        if ($tool -in 'claude','codex','muse','pi') {
            # Pin optional tools even when absent to prevent desktop overrides.
            $config.env["ASP_$($tool.ToUpperInvariant())_PATH"] = $exe ?? "$env:USERPROFILE\.local\bin\$tool.exe"
        }
        if ($exe) { Split-Path $exe }
    }
    $config.env.PATH = (@($bins | Select-Object -Unique) + "$env:SystemRoot\System32" + $env:SystemRoot) -join ';'
    Write-AtomicText $configPath ($config | ConvertTo-Json -Depth 16)
}

function Read-Environment {
    $config = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json -AsHashtable
    if ($config.socketPath -ne $socket) { throw 'Wrong namespace socket' }
    # Only emit declared path settings. Never export credentials or the SSH environment.
    $keys = $pathKeys + 'PATH'
    if ($config.env.Contains('CLAUDE_CODE_GIT_BASH_PATH')) { $keys += 'CLAUDE_CODE_GIT_BASH_PATH' }
    foreach ($key in $config.env.Keys) {
        if ($key -cnotin $keys) { throw "Unsupported aspd environment key: $key" }
    }
    $lines = foreach ($key in $keys) {
        $value = $config.env[$key]
        if ($value -isnot [string] -or $value -match '[\r\n\x00"]') { throw "Invalid $key" }
        $paths = if ($key -eq 'PATH') { $value.Split(';') } else { $value }
        foreach ($path in $paths) {
            if (![IO.Path]::IsPathFullyQualified($path)) { throw "Expected absolute path in $key" }
        }
        "$key=$value"
    }
    ($lines -join "`n") + "`n"
}

function Invoke-Control($Operation) {
    $reply = & $keeper $Operation --name $name --root $root | Out-String
    if ($LASTEXITCODE) { throw "Keeper $Operation failed for $name" }
    $reply | ConvertFrom-Json
}

function Get-Serving {
    # Read version and SIO_AF_UNIX_GETPEERPID from the *same* connection.
    $client = [Net.Sockets.Socket]::new('Unix','Stream','Unspecified')
    try {
        $client.ReceiveTimeout = $client.SendTimeout = 2000
        $client.Connect([Net.Sockets.UnixDomainSocketEndPoint]::new($socket))
        $bytes = [byte[]]::new(4)
        # Winsock populates the buffer but reports zero bytes on Windows 11.
        $null = $client.IOControl(0x58000100, $null, $bytes)
        $peer = [BitConverter]::ToUInt32($bytes,0)
        if (!$peer) { throw 'No AF_UNIX peer PID' }
        $process = Get-Process -Id $peer
        $created = $process.StartTime.ToFileTimeUtc().ToString()
        $parent = $process.Parent.Id
        $stream = [Net.Sockets.NetworkStream]::new($client)
        $writer = [IO.StreamWriter]::new($stream)
        $writer.WriteLine('{"jsonrpc":"2.0","id":1,"method":"version","params":{}}')
        $writer.Flush()
        $reply = [IO.StreamReader]::new($stream).ReadLine() | ConvertFrom-Json
        if (!$reply.result.release.releaseId -or $process.HasExited) { throw 'No live release' }
        @{ pid=$peer; created=$created; parent=$parent; version=$reply.result }
    } finally { $client.Dispose() }
}

function Get-Status {
    $control = try { Invoke-Control status 2>$null } catch { $null }
    $serving = try { Get-Serving } catch { Write-Verbose "$_"; $null }
    $release = $serving.version.release
    $selected = try { Get-Content -Raw -LiteralPath "$current\release.json" | ConvertFrom-Json } catch { $null }
    $owned = $null -ne $serving -and $serving.pid -eq $control.servicePid -and
        $serving.created -ceq $control.serviceCreated -and $serving.parent -eq $control.keeperPid
    $matches = $null -ne $selected -and $release.releaseId -ceq $selected.releaseId -and
        $release.sourceCommit -ceq $selected.sourceCommit -and $release.sourceCommit -cmatch '^[0-9a-f]{40}$'
    if ($serving.version.frontDoor) {
        $matches = $matches -and $serving.version.frontDoor.sourceCommit -ceq $release.sourceCommit
    }
    [ordered]@{
        ok = $owned -and $matches -and $control.stopped -eq $false
        role = if ($serving) { $serving.version.frontDoor.role ?? 'direct' }
        sourceCommit = $release.sourceCommit
        releaseId = $release.releaseId
        runningEqualsSelected = $matches
        keeperPid = $control.keeperPid
        servicePid = $control.servicePid
        servingPid = $serving.pid
        keeperOwned = $owned
        stopped = $control.stopped
    }
}

function Receive-Raspd($Path) {
    $file = [IO.File]::Open($Path,'CreateNew','Write','None')
    try { $Payload.CopyTo($file) } finally { $file.Dispose() }
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash
    if (!$actual -or $actual -ne $Digest) { throw 'raspd SHA-256 mismatch after transfer' }
    [Console]::Error.WriteLine("Verified raspd SHA-256 $Digest")
}

function Build-Release {
    $source = "$ns\build-$([guid]::NewGuid().ToString('N').Substring(0,8))"
    $null = New-Item -ItemType Directory $source
    $native = "$ns\raspd-$([guid]::NewGuid()).exe"
    Push-Location $source
    try {
        $nativeArgs = @()
        if ($Role -eq 'sole') {
            Receive-Raspd $native
            $nativeArgs = @('--raspd-windows',$native,'--raspd-sha256',$Digest)
        }
        $PSNativeCommandUseErrorActionPreference = $true
        git init -q
        git fetch -q --no-tags --depth=1 git@github.com:lherron/agent-spaces.git $Commit
        git -c core.autocrlf=false checkout -q --detach FETCH_HEAD
        if ((git rev-parse HEAD) -cne $Commit -or (git status --porcelain)) { throw 'Wrong or dirty source' }
        bun install --frozen-lockfile --ignore-scripts | Out-Host
        if (!(Test-Path $configPath)) {
            bun scripts/aspd-service.ts init $ns | Out-Null
            Initialize-Environment
        }
        # The Windows builder seals, atomically renames and inspects the release.
        $report = bun scripts/asp-release.ts build --output-root "$ns\releases" @nativeArgs | ConvertFrom-Json
        if (!$report.ok -or $report.sourceCommit -cne $Commit) { throw 'Release build mismatch' }
        if ($Role -eq 'sole') {
            $installed = Join-Path $report.releasePath 'libexec\aspd.exe'
            if ((Get-FileHash -LiteralPath $installed -Algorithm SHA256).Hash -ne $Digest) {
                throw 'Installed aspd differs from the cross-built raspd'
            }
        }
        $report
    } finally {
        Pop-Location
        [IO.File]::Delete($native)
        Remove-Item -LiteralPath $source -Recurse -Force
    }
}

function Show-RestartNotice {
    # Advisory: the kernel's 5-second box inside the Runewright game, for the real aspd only. Its output
    # stays off stdout, which carries this script's JSON. It never stops a restart.
    if ($TestTask) { return }
    try {
        $start = [Diagnostics.ProcessStartInfo]::new("$env:USERPROFILE\praesidium\bin\praesidium-kernel.exe",'notice --what ASPD')
        $start.RedirectStandardOutput = $start.RedirectStandardError = $start.CreateNoWindow = $true
        $notice = [Diagnostics.Process]::Start($start)
        if (!$notice.WaitForExit(10000)) { $notice.Kill(); throw 'no answer in 10 seconds' }
        if ($notice.ExitCode) { throw $notice.StandardError.ReadToEnd().Trim() }
        [Console]::Error.WriteLine("Restart notice $($notice.StandardOutput.ReadToEnd().Trim())")
    } catch { [Console]::Error.WriteLine("Restart notice skipped: $_") }
}

function Select-Release($Path) {
    $next = "$ns\next-$([guid]::NewGuid())"
    $old = Get-Item -LiteralPath $current -ErrorAction SilentlyContinue
    if ($old -and $old.LinkType -ne 'Junction') { throw "Expected junction at $current" }
    $target = $old.LinkTarget
    $null = New-Item -ItemType Junction -Path $next -Target $Path
    try {
        if ($old) { [IO.Directory]::Delete($current) }
        [IO.Directory]::Move($next,$current)
    } catch {
        if ($old -and !(Test-Path $current)) {
            $null = New-Item -ItemType Junction -Path $current -Target $target
        }
        throw
    }
}

function Remove-OldReleases($Previous) {
    # Keep the rollback, newest three, selection, any image or command
    # referring to an older release, and every release HRC still needs. Without
    # a complete answer from HRC, throw and remove nothing.
    # Never traverse a directory junction.
    $selected = (Get-Item -LiteralPath $current).LinkTarget
    if (!$selected) { throw 'Missing selection' }
    $releases = Get-ChildItem -Directory "$ns\releases" |
        Where-Object { !$_.LinkType -and $_.Name -match '^asp-[0-9a-f]{12}-\d{8}T\d{6}Z-[0-9a-f]{6}$' } |
        Sort-Object CreationTimeUtc -Descending | Select-Object -Skip 3
    if (!$releases) { return }
    $processes = Get-CimInstance Win32_Process -Property ExecutablePath,CommandLine
    if (!$processes) { throw 'Empty process scan' }
    $hrcSocket = Join-Path (Split-Path $ns) 'run\hrc\hrc.sock'
    $answer = curl.exe -sS -f -m 10 --unix-socket $hrcSocket http://hrc/v1/broker-releases
    if ($LASTEXITCODE) { throw 'HRC did not say which releases it needs' }
    $answer = "$answer" | ConvertFrom-Json -AsHashtable
    if ($answer -isnot [hashtable] -or $answer['releases'] -isnot [array]) { throw 'HRC answered without a release list' }
    $needed = @($answer['releases'] | ForEach-Object {
        if ($_ -isnot [hashtable] -or $_['releaseId'] -isnot [string]) { throw 'HRC listed an entry with no id' }
        $_['releaseId']
    })
    foreach ($dir in $releases) {
        if ($dir.FullName -eq $selected -or $dir.Name -eq $Previous -or $dir.Name -in $needed) { continue }
        if ($processes | Where-Object {
            $_.ExecutablePath -like "*$($dir.Name)*" -or $_.CommandLine -like "*$($dir.Name)*"
        }) { continue }
        Remove-Item -LiteralPath $dir.FullName -Recurse -Force
    }
}

function Deploy {
    $before = Get-Status
    if ($kernelOption -and $before.keeperPid) {
        $action = (Get-ScheduledTask -TaskName $name).Actions
        if (!$action.Arguments.Contains($kernelOption)) {
            throw "Unregister the legacy isolated keeper $name before deploying. It lacks a private kernel root."
        }
    }
    if ($before.ok -and $before.role -eq $Role -and $before.sourceCommit -ceq $Commit -and (Test-Path $envPath) -and
        [IO.File]::ReadAllText($envPath) -ceq (Read-Environment)) {
        if ($Payload) { $Payload.CopyTo([IO.Stream]::Null) }
        return $before
    }
    if ($before.stopped) { throw "Keeper $name is explicitly stopped. Start it before deploying." }
    if ($before.servingPid -and !$before.keeperOwned) { throw 'Socket served outside keeper' }
    if (!$before.keeperPid -and (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue)) {
        throw "Registered keeper $name is unavailable. Wait for its scheduled recovery."
    }
    if (Test-Path $configPath) { $null = Read-Environment }
    if ($Role -eq 'sole' -and !$Payload) { return 'build' }
    $release = Build-Release
    $content = Read-Environment
    Write-AtomicText $envPath $content
    if ([IO.File]::ReadAllText($envPath) -cne $content) { throw 'Keeper environment mismatch' }
    if ($before.keeperPid) { Show-RestartNotice }
    Select-Release $release.releasePath
    if ($before.keeperPid) {
        $null = Invoke-Control restart
    } else {
        # Stable Windows service entry point for the release's implementation.
        $command = '"{0}\libexec\aspd.exe" serve --release-root "{0}" --socket "{1}" --log "{2}\logs\aspd.log" --stop-on-stdin-eof{3}' -f $current,$socket,$ns,$kernelOption
        $options = '--root "{0}" --env-file "{2}" --grace-seconds 30 --stdout "{1}\logs\aspd.out.log" --stderr "{1}\logs\aspd.err.log"' -f $root,$ns,$envPath
        $null = & $register -Name $name -Keeper $keeper -KeeperOptions $options -ServiceCommand $command -WorkingDirectory $ns
    }
    $deadline = [DateTime]::UtcNow.AddSeconds(65)
    do {
        $after = Get-Status
        if ($after.ok -and $after.role -eq $Role -and $after.sourceCommit -ceq $Commit -and $after.releaseId -ceq $release.releaseId) {
            try { Remove-OldReleases $before.releaseId } catch { [Console]::Error.WriteLine("Retention skipped: $_") }
            return $after
        }
        Start-Sleep -Milliseconds 300
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "Activation failed. Check $ns\logs. Last status: $(ConvertTo-Json -Compress $after)"
}

if (!(Test-Path $keeper -PathType Leaf) -or !(Test-Path $register -PathType Leaf)) {
    if ($Verb -eq 'status') { Get-Status | ConvertTo-Json -Compress }
    throw "Install HRC keeper under $hrc first"
}
if ($Verb -eq 'status') {
    Get-Status | ConvertTo-Json -Compress
} else {
    $usage = & $keeper --help | Out-String
    if ($LASTEXITCODE -or $usage -notmatch '--env-file') {
        throw 'Install HRC keeper 2141ea0d or later with --env-file support'
    }
    $null = New-Item -ItemType Directory -Force $ns
    $lock = [IO.File]::Open("$ns\deploy.lock",'OpenOrCreate','ReadWrite','None')
    try {
        $result = Deploy
        if ($result -is [string]) { $result } else { $result | ConvertTo-Json -Compress }
    } finally { $lock.Dispose() }
}
