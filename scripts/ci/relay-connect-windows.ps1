# `md-runbook relay-connect` as the ProxyCommand of Windows' own ssh.exe (docs/features/cli.md,
# "On Windows"), on one Windows CI runner:
#   - sshd on 127.0.0.1:2222 (scripts/ci/start-sshd-windows.ps1, already started);
#   - the relay (apps/relay, built) in pairing mode on 127.0.0.1:8022;
#   - the Go connector (md-runbook-relay-connect.exe) registered there as ci-win, splicing to sshd;
#   - the command line installed by `npm install -g` from its package, as a user has it;
#   - ssh.exe with each ProxyCommand form: `cmd /d /c md-runbook …`, node.exe + cli.js (also a
#     quoted path with a space, and with /), md-runbook.cmd, `--token-file ~/…`, `%%`, 1 MB each
#     way; a wrong host key, a bare `md-runbook` (CreateProcessW finds no .exe) and %USERPROFILE%
#     (ssh: unknown key %U) must fail. Each is a sentence of the docs.
# All cases run, then a table goes to the job summary (with how the relay saw each session end);
# a case that went otherwise fails the step.
param([Parameter(Mandatory)][string]$Connector)
$ErrorActionPreference = 'Stop'

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$w = Join-Path $env:RUNNER_TEMP 'relay-win'
New-Item -ItemType Directory -Force $w | Out-Null
$sshdDir = Join-Path $env:RUNNER_TEMP 'sshd'
$ssh = Join-Path $env:WINDIR 'System32\OpenSSH\ssh.exe'
$keygen = Join-Path $env:WINDIR 'System32\OpenSSH\ssh-keygen.exe'
$user = $env:USERNAME
$relayUrl = 'ws://127.0.0.1:8022'
$procs = @()

function Read-Shared([string]$f) {
  # The relay and the connector still write their logs: open them shared.
  try {
    $s = [IO.File]::Open($f, 'Open', 'Read', 'ReadWrite, Delete')
    $r = [IO.StreamReader]::new($s)
    $t = $r.ReadToEnd()
    $r.Close()
    return $t
  } catch { return '' }
}
function Show-Logs {
  foreach ($f in 'relay.log', 'relay.err', 'connector.log', 'connector.out') {
    Write-Host "--- $f"
    Write-Host (Read-Shared (Join-Path $w $f))
  }
  Write-Host '--- sshd.log'
  Write-Host (Read-Shared (Join-Path $sshdDir 'sshd.log'))
}
function Stop-All { foreach ($p in $procs) { try { Stop-Process -Id $p.Id -Force -ErrorAction Stop } catch {} } }
function Fail([string]$m) {
  Write-Host "FAIL: $m"
  Show-Logs
  Stop-All
  exit 1
}
function Hex([int]$n) { [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes($n)).ToLowerInvariant() }
# Only this user, SYSTEM and Administrators: ssh refuses a private key others can read.
function Protect([string]$f) { icacls $f /inheritance:r /grant:r "$($user):F" 'SYSTEM:F' 'Administrators:F' | Out-Null }

& $ssh -V
Write-Host "PSNativeCommandArgumentPassing: $PSNativeCommandArgumentPassing"

# ---- keys, known_hosts, tokens ----
$key = Join-Path $w 'client'
& $keygen -q -t ed25519 -N '' -C ci-win-client -f $key
if ($LASTEXITCODE) { Fail 'ssh-keygen (client) failed' }
Protect $key
$auth = Join-Path $sshdDir 'authorized_keys'
Add-Content -Path $auth -Value (Get-Content "$key.pub") -Encoding ascii
& $keygen -q -t ecdsa -b 256 -N '' -C not-the-host -f (Join-Path $w 'wrong_host_key')
if ($LASTEXITCODE) { Fail 'ssh-keygen (wrong host key) failed' }
$hostPub = (Get-Content (Join-Path $sshdDir 'host_ecdsa.pub')).Split(' ')[0..1] -join ' '
$wrongPub = (Get-Content (Join-Path $w 'wrong_host_key.pub')).Split(' ')[0..1] -join ' '
$kh = (Join-Path $w 'known_hosts') -replace '\\', '/'
$wrongKh = (Join-Path $w 'wrong_known_hosts') -replace '\\', '/'
Set-Content -Path $kh -Value "ci-win $hostPub" -Encoding ascii
Set-Content -Path $wrongKh -Value "ci-win $wrongPub" -Encoding ascii

$clientToken = Hex 32
$connectorToken = "mdrbc-$(Hex 32)"
Set-Content -Path (Join-Path $w 'connectors') -Value "ci-win $connectorToken 127.0.0.0/8" -Encoding ascii
Set-Content -Path (Join-Path $w 'clients') -Value "$clientToken ci-win" -Encoding ascii
Set-Content -Path (Join-Path $w 'connector-token') -Value $connectorToken -Encoding ascii
# The client token where the docs put it (~/.config/md-runbook/relay-token), and once more under a
# name with a % in it (written %% in a ProxyCommand).
$cfg = Join-Path $HOME '.config\md-runbook'
New-Item -ItemType Directory -Force $cfg | Out-Null
Set-Content -Path (Join-Path $cfg 'relay-token') -Value $clientToken -Encoding ascii
Set-Content -LiteralPath (Join-Path $HOME 'relay%token') -Value $clientToken -Encoding ascii

# ---- the relay, pairing mode ----
$node = (Get-Command node).Source
$env:RELAY_PORT = '8022'
$env:RELAY_ID = 'r1'
$env:RELAY_CONNECTORS_FILE = Join-Path $w 'connectors'
$env:RELAY_CLIENTS_FILE = Join-Path $w 'clients'
$procs += Start-Process -FilePath $node -ArgumentList 'dist/src/main.js' -WorkingDirectory (Join-Path $root 'apps\relay') `
  -RedirectStandardOutput (Join-Path $w 'relay.log') -RedirectStandardError (Join-Path $w 'relay.err') -NoNewWindow -PassThru
Remove-Item env:RELAY_PORT, env:RELAY_ID, env:RELAY_CONNECTORS_FILE, env:RELAY_CLIENTS_FILE
$up = $false
for ($i = 0; $i -lt 30; $i++) {
  try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 http://127.0.0.1:8022/healthz | Out-Null; $up = $true; break } catch { Start-Sleep -Seconds 1 }
}
if (-not $up) { Fail 'the relay does not answer on 127.0.0.1:8022' }
Write-Host 'ok: the relay answers on 127.0.0.1:8022'

# ---- the connector (Go), to sshd ----
$env:MDRB_RELAY_URLS = $relayUrl
$env:MDRB_RELAY_NAME = 'ci-win'
$env:MDRB_RELAY_TOKEN_FILE = Join-Path $w 'connector-token'
$env:MDRB_RELAY_SSHD = '127.0.0.1:2222'
$env:MDRB_RELAY_SPREAD_SOURCES = 'no' # Linux only
$env:MDRB_RELAY_SESSIONS_DIR = Join-Path $w 'sessions'
$procs += Start-Process -FilePath $Connector -RedirectStandardError (Join-Path $w 'connector.log') `
  -RedirectStandardOutput (Join-Path $w 'connector.out') -NoNewWindow -PassThru
Remove-Item env:MDRB_RELAY_URLS, env:MDRB_RELAY_NAME, env:MDRB_RELAY_TOKEN_FILE, env:MDRB_RELAY_SSHD, env:MDRB_RELAY_SPREAD_SOURCES, env:MDRB_RELAY_SESSIONS_DIR
$up = $false
for ($i = 0; $i -lt 30; $i++) {
  if ((Read-Shared (Join-Path $w 'relay.log')) -match '"event":"connector-up"') { $up = $true; break }
  Start-Sleep -Seconds 1
}
if (-not $up) { Fail "the connector didn't register at the relay" }
Write-Host 'ok: the connector is up at the relay'
if ((Read-Shared (Join-Path $w 'connector.log')) -match '"event":"warning"') { Write-Host '::warning::the connector warns (see its log at the end)' }

# ---- the command line, as npm installed it ----
$cli = Join-Path (npm root -g).Trim() 'md-runbook\cli.js'
if (-not (Test-Path $cli)) { Fail "no ${cli}: npm install -g didn't put the package there" }
$shim = (Get-Command md-runbook.cmd).Source
Write-Host "node: $node"
Write-Host "cli.js: $cli"
Write-Host "npm's shim: $shim"
# node.exe under a path with a space, as C:\Program Files\nodejs\node.exe is.
$spaced = Join-Path $w 'node js'
New-Item -ItemType Directory -Force $spaced | Out-Null
Copy-Item $node (Join-Path $spaced 'node.exe')
$spacedNode = Join-Path $spaced 'node.exe'

# ---- the cases ----
function Get-RelayCloses {
  (Read-Shared (Join-Path $w 'relay.log')) -split "`r?`n" | Where-Object { $_ -match '"event":"close"' } |
    ForEach-Object { if ($_ -match '"why":"([^"]*)"') { $Matches[1] } else { '?' } }
}
function Get-Proxies { @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'relay-connect' }) }
$results = [Collections.Generic.List[object]]::new()

# Run ssh.exe: arguments passed one by one (no shell quoting in between), stdin given then closed.
function Invoke-Ssh([string[]]$Target, [string]$Command, [string]$KnownHosts, [string]$Stdin) {
  $psi = [Diagnostics.ProcessStartInfo]::new($ssh)
  $base = @('-F', 'none', '-T', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-i', $key,
    '-o', 'StrictHostKeyChecking=yes', '-o', "UserKnownHostsFile=$KnownHosts", '-o', 'HostKeyAlias=ci-win',
    '-o', 'ConnectTimeout=30')
  foreach ($a in $base + $Target + @($Command)) { $psi.ArgumentList.Add($a) }
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $started = Get-Date
  $p = [Diagnostics.Process]::Start($psi)
  $o = $p.StandardOutput.ReadToEndAsync()
  $e = $p.StandardError.ReadToEndAsync()
  if ($Stdin) { $p.StandardInput.Write($Stdin) }
  $p.StandardInput.Close()
  if ($p.WaitForExit(90000)) { $p.WaitForExit(); $code = "$($p.ExitCode)" } else { $p.Kill($true); $code = 'timeout' }
  $secs = [math]::Round(((Get-Date) - $started).TotalSeconds, 1)
  # The ProxyCommand inherits ssh's stderr: it stays open while the proxy runs.
  $err = if ($e.Wait(15000)) { $e.Result } else { '(stderr still held open 15 s after ssh ended: the proxy runs on)' }
  $out = if ($o.Wait(5000)) { $o.Result } else { '' }
  [pscustomobject]@{ Code = $code; Out = $out; Err = $err; Seconds = $secs }
}

# Case LABEL EXPECT PROXY: EXPECT is pass (exit 0 and the command's output back), fail (exit not 0
# and stderr matching -ErrPattern) or record (either: the outcome is the finding).
function Case {
  param([string]$Label, [string]$Expect, [string]$Proxy, [string[]]$Direct,
    [string]$Command = 'echo relay-ok', [string]$OutPattern = 'relay-ok', [string]$ErrPattern = '',
    [string]$KnownHosts = $kh, [string]$Stdin = '')
  $target = if ($Direct) { $Direct } else { @('-o', "ProxyCommand=$Proxy", "$user@ci-win") }
  Write-Host ''
  Write-Host "=== $Label ($Expect)"
  if ($Proxy) { Write-Host "ProxyCommand=$Proxy" }
  $closesBefore = @(Get-RelayCloses).Count
  $r = Invoke-Ssh -Target $target -Command $Command -KnownHosts $KnownHosts -Stdin $Stdin
  $worked = $r.Code -eq '0' -and $r.Out -match $OutPattern
  # A proxy still running 10 s after ssh ended.
  $left = 0
  $relayClose = ''
  if ($Proxy) {
    for ($i = 0; $i -lt 10 -and (Get-Proxies).Count -gt 0; $i++) { Start-Sleep -Seconds 1 }
    $left = (Get-Proxies).Count
    Get-Proxies | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    # How the relay saw the session end: "client closed" (1000) or "client closed 1006" (cut).
    Start-Sleep -Milliseconds 500
    $relayClose = (@(Get-RelayCloses) | Select-Object -Skip $closesBefore) -join '; '
  }
  $ok = switch ($Expect) {
    'pass' { $worked -and $left -eq 0 }
    'fail' { $r.Code -ne '0' -and $r.Code -ne 'timeout' -and $r.Err -match $ErrPattern }
    default { $true }
  }
  $outShown = if ($r.Out.Length -gt 300) { $r.Out.Substring(0, 120) + " … ($($r.Out.Length) chars) … " + $r.Out.Substring($r.Out.Length - 120) } else { $r.Out }
  Write-Host "exit: $($r.Code) in $($r.Seconds) s; proxies left running: $left; worked: $worked; relay: $relayClose"
  Write-Host "--- stdout"; Write-Host $outShown.Trim()
  Write-Host "--- stderr"; Write-Host $r.Err.Trim()
  $firstErr = ($r.Err -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -First 1)
  $results.Add([pscustomobject]@{ Case = $Label; Expect = $Expect; Exit = $r.Code; Worked = $worked; Left = $left; Ok = $ok; Relay = $relayClose; Stderr = "$firstErr" })
}

$rc = "relay-connect --relay $relayUrl --name ci-win"
$tf = '--token-file ~/.config/md-runbook/relay-token'
$lines = (1..20000 | ForEach-Object { "line-$_ " + ('x' * 40) }) -join "`n"

Case -Label 'direct (no relay, the control)' -Expect pass -Direct @('-p', '2222', "$user@127.0.0.1")
Case -Label 'cmd /d /c md-runbook' -Expect pass -Proxy "cmd /d /c md-runbook $rc $tf"
Case -Label 'node.exe cli.js' -Expect pass -Proxy "$node $cli $rc $tf"
Case -Label 'node.exe cli.js, quoted path with a space' -Expect pass -Proxy "`"$spacedNode`" $cli $rc $tf"
Case -Label 'node.exe cli.js, forward slashes' -Expect pass -Proxy "$($node -replace '\\', '/') $($cli -replace '\\', '/') $rc $tf"
Case -Label 'node.exe cli.js, --token-file ~/relay%%token' -Expect pass -Proxy "$node $cli $rc --token-file ~/relay%%token"
Case -Label 'cmd /d /c md-runbook, --token-file ~/relay%%token' -Expect pass -Proxy "cmd /d /c md-runbook $rc --token-file ~/relay%%token"
Case -Label 'cmd /d /c md-runbook, 20000 lines out' -Expect pass -Proxy "cmd /d /c md-runbook $rc $tf" `
  -Command 'for /l %i in (1,1,20000) do @echo line-%i' -OutPattern 'line-20000'
Case -Label 'direct, 20000 lines in (the control)' -Expect pass -Direct @('-p', '2222', "$user@127.0.0.1") `
  -Command 'find /c /v ""' -OutPattern '\b20000\b' -Stdin "$lines`n"
Case -Label 'cmd /d /c md-runbook, 20000 lines in' -Expect pass -Proxy "cmd /d /c md-runbook $rc $tf" `
  -Command 'find /c /v ""' -OutPattern '\b20000\b' -Stdin "$lines`n"
Case -Label 'cmd /d /c md-runbook, wrong host key' -Expect fail -Proxy "cmd /d /c md-runbook $rc $tf" `
  -KnownHosts $wrongKh -ErrPattern 'REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed'
Case -Label 'node.exe cli.js, wrong host key' -Expect fail -Proxy "$node $cli $rc $tf" `
  -KnownHosts $wrongKh -ErrPattern 'REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed'
Case -Label 'bare md-runbook' -Expect fail -Proxy "md-runbook $rc $tf" -ErrPattern 'CreateProcessW failed error:2'
Case -Label 'md-runbook.cmd' -Expect pass -Proxy "md-runbook.cmd $rc $tf"
Case -Label 'node.exe cli.js, --token-file %USERPROFILE%/...' -Expect fail -Proxy "$node $cli $rc --token-file %USERPROFILE%/.config/md-runbook/relay-token" -ErrPattern 'unknown key %U'

# ---- the table ----
$table = @('| Case | Expected | Exit | Worked | Proxies left | Relay saw | Result | First stderr line |', '| --- | --- | --- | --- | --- | --- | --- | --- |')
foreach ($r in $results) {
  $res = if ($r.Ok) { 'ok' } else { '**FAILED**' }
  $table += "| $($r.Case) | $($r.Expect) | $($r.Exit) | $($r.Worked) | $($r.Left) | $($r.Relay) | $res | $($r.Stderr -replace '\|', '/') |"
}
Write-Host ''
$table | ForEach-Object { Write-Host $_ }
if ($env:GITHUB_STEP_SUMMARY) {
  Add-Content -Path $env:GITHUB_STEP_SUMMARY -Value (@('## ssh.exe with relay-connect as ProxyCommand', '', "``$((& $ssh -V 2>&1) -join ' ')``", '') + $table)
}

$bad = @($results | Where-Object { -not $_.Ok })
if ($bad.Count -gt 0) { Fail "$($bad.Count) case(s) went wrong: $(($bad | ForEach-Object Case) -join '; ')" }
Show-Logs
Stop-All
Write-Host 'relay-connect on Windows: all checks passed'
