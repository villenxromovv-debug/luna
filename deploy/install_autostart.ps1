# Install or remove Klypix autostart for the current user (no admin rights needed).

param(
    [switch]$Remove
)

$startup = [Environment]::GetFolderPath("Startup")
$source = Join-Path $PSScriptRoot "klypix-autostart.vbs"
$target = Join-Path $startup "klypix-autostart.vbs"

if ($Remove) {
    if (Test-Path $target) { Remove-Item $target -Force; "removed: $target" } else { "nothing to remove" }
    return
}

if (-not (Test-Path $source)) { throw "missing $source" }
Copy-Item $source $target -Force
"installed: $target"
