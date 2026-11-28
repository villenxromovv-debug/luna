# Publish Klypix on this PC through Tailscale Funnel.
#
# Funnel must be enabled once for the tailnet in the admin console. The script
# checks that, enables the funnel for the local gate, then proves the public URL
# answers with the expected 401 from the password gate.
#
# Idempotent. Safe to re-run.

$ErrorActionPreference = "Stop"

$ts = "C:\Program Files\Tailscale\tailscale.exe"
$gateUrl = "http://127.0.0.1:8010"
$funnelPort = 443
$logDir = Join-Path $PSScriptRoot "logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

if (-not (Test-Path $ts)) { throw "tailscale CLI not found: $ts" }

function Invoke-Ts([string[]]$arguments, [int]$timeoutSeconds = 30) {
    $out = Join-Path $logDir "ts-out.txt"
    $err = Join-Path $logDir "ts-err.txt"
    Remove-Item $out, $err -ErrorAction SilentlyContinue
    $p = Start-Process -FilePath $ts -ArgumentList $arguments -NoNewWindow -PassThru `
        -RedirectStandardOutput $out -RedirectStandardError $err
    if (-not $p.WaitForExit($timeoutSeconds * 1000)) {
        # Some tailscale builds keep the process alive while it waits for the
        # daemon, so read whatever it printed before killing it.
        try { $p.Kill() } catch {}
        $partial = ""
        foreach ($f in @($out, $err)) {
            if (Test-Path $f) { $partial += (Get-Content $f -Raw -ErrorAction SilentlyContinue) }
        }
        return @{ Code = -1; Text = $partial }
    }
    $text = ""
    foreach ($f in @($out, $err)) {
        if (Test-Path $f) { $text += (Get-Content $f -Raw -ErrorAction SilentlyContinue) }
    }
    return @{ Code = $p.ExitCode; Text = $text }
}

function Test-Port([int]$port) {
    return [bool](Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)
}

if (-not (Test-Port 8010)) {
    throw "Klypix gate is not listening on 8010. Start it with deploy\start_klypix.ps1 first."
}

# 1. Is a funnel already configured?
$status = Invoke-Ts @("funnel", "status")
if ($status.Text -match "https://[a-z0-9-]+\.ts\.net") {
    $publicHost = [regex]::Match($status.Text, "https://([a-z0-9-]+\.ts\.net)").Groups[1].Value
    Write-Host "Funnel already configured, not touching it."
} else {
    # 2. Try to enable it. When the tailnet has Funnel disabled, Tailscale prints
    #    the console link and exits non-zero.
    $enable = Invoke-Ts @("funnel", "--bg", "--https=$funnelPort", $gateUrl) 60
    if ($enable.Text -match "not enabled") {
        $link = [regex]::Match($enable.Text, "https://login\.tailscale\.com/\S+")
        Write-Host "Funnel is disabled for this tailnet."
        if ($link.Success) { Write-Host "Enable it here: $($link.Value)" }
        else { Write-Host "Enable it in the Tailscale admin console: https://login.tailscale.com/f/funnel" }
        exit 2
    }
    $status = Invoke-Ts @("funnel", "status")
    $publicHost = [regex]::Match($status.Text, "https://([a-z0-9-]+\.ts\.net)").Groups[1].Value
    if (-not $publicHost) {
        Write-Host $status.Text
        throw "could not read the public Funnel hostname from tailscale output"
    }
}

$url = "https://$publicHost"
Write-Host "Public address: $url"
Write-Host "Gate password file: $env:USERPROFILE\.luna-remote\password.txt"

# 3. Prove it from the outside, not from localhost.
for ($i = 0; $i -lt 10; $i++) {
    Start-Sleep -Seconds 3
    $code = & curl.exe -s -o NUL -w "%{http_code}" --max-time 20 $url/ 2>$null
    if ($code -eq "401") {
        Write-Host "OK: public address answers 401 without a password, as expected."
        exit 0
    }
    Write-Host "waiting for certificate or DNS, last status: $code"
}
throw "public address did not answer with 401 in time"
