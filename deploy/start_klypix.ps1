# Start Klypix in service mode: app on 127.0.0.1:8000, password gate on 127.0.0.1:8010.
# Idempotent: skips a process when its port is already listening.
# Invoked by klypix-autostart.vbs from the Startup folder.

$ErrorActionPreference = "Stop"

$repo = "C:\Users\vlln\Documents\luna"
$python = Join-Path $repo ".venv\Scripts\python.exe"
$pythonw = Join-Path $repo ".venv\Scripts\pythonw.exe"
$logs = Join-Path $repo "deploy\logs"
$secretFile = Join-Path $env:USERPROFILE ".luna-remote\password.txt"

New-Item -ItemType Directory -Force -Path $logs | Out-Null

if (-not (Test-Path $python)) { throw "venv python not found: $python" }
if (-not (Test-Path $pythonw)) { $pythonw = $python }

function Test-Port([int]$port) {
    $conn = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
    return [bool]$conn
}

function Start-Hidden([string]$file, [string[]]$arguments, [string]$outLog, [string]$errLog) {
    $p = Start-Process -FilePath $file -ArgumentList $arguments -WorkingDirectory $repo `
        -WindowStyle Hidden -PassThru -RedirectStandardOutput $outLog -RedirectStandardError $errLog
    return $p
}

$env:PYTHONUTF8 = "1"
$env:PYTHONIOENCODING = "utf-8"
# Public mode: job endpoints and media files require a signed-in account.
$env:KLYPIX_LOCK_API = "1"
if (Test-Path $secretFile) {
    $env:KLYPIX_SECRET = (Get-Content $secretFile -Raw).Trim()
}

if (-not (Test-Port 8000)) {
    $p = Start-Hidden $pythonw @("-m", "uvicorn", "luna.app:app", "--host", "127.0.0.1", "--port", "8000") `
        (Join-Path $logs "server.out.log") (Join-Path $logs "server.err.log")
    Add-Content (Join-Path $logs "autostart.log") ("{0} server pid={1}" -f (Get-Date -Format s), $p.Id)
}

if (-not (Test-Port 8010)) {
    $p = Start-Hidden $pythonw @("deploy\auth_gate.py") `
        (Join-Path $logs "gate.out.log") (Join-Path $logs "gate.err.log")
    Add-Content (Join-Path $logs "autostart.log") ("{0} gate pid={1}" -f (Get-Date -Format s), $p.Id)
}

# Wait for both ports, then report.
$ok = $false
for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 500
    if ((Test-Port 8000) -and (Test-Port 8010)) { $ok = $true; break }
}
Add-Content (Join-Path $logs "autostart.log") ("{0} ready={1}" -f (Get-Date -Format s), $ok)
