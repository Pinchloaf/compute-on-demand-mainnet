<#
Compute on Demand worker - Windows install (per-user, no admin rights needed).

  powershell -ExecutionPolicy Bypass -File install.ps1 -HubUrl https://hub.example.com
  powershell -ExecutionPolicy Bypass -File install.ps1 -HubUrl https://hub.example.com -Headless   # no tray icon (agents/servers)

What it does:
  1. Checks Node.js 22+ is installed (winget install OpenJS.NodeJS.LTS if not; Node 20 is end-of-life since 2026-04-30).
  2. Copies the worker to %LOCALAPPDATA%\ComputeOnDemand\app  (data/config stay in %LOCALAPPDATA%\ComputeOnDemand).
  3. Writes config.json with the hub URL (ComfyUI 127.0.0.1:8188 and LM Studio 127.0.0.1:1234 by default).
  4. Adds a Startup-folder shortcut so the tray app (or the hidden headless worker) starts at logon.
It does NOT approve owner consent or register: run "cod-worker consent" then "cod-worker register" afterwards.
Opens no inbound ports: the worker only makes outbound HTTPS requests to the hub.
#>
param(
  [Parameter(Mandatory = $true)][string]$HubUrl,
  [switch]$Headless,
  [string]$InstallDir = "$env:LOCALAPPDATA\ComputeOnDemand\app"
)
$ErrorActionPreference = "Stop"

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Write-Host "Node.js is required. Install it with:  winget install OpenJS.NodeJS.LTS  then re-run this script."; exit 1 }
$ver = (& node --version).TrimStart("v").Split(".")[0]
if ([int]$ver -lt 22) { Write-Host "Node.js 22 or newer is required (found $(& node --version); Node 20 and older get no security fixes). Update with:  winget upgrade OpenJS.NodeJS.LTS"; exit 1 }

$src = Split-Path -Parent $PSScriptRoot   # ...\worker
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
Copy-Item -Recurse -Force -Path (Join-Path $src "*") -Destination $InstallDir

$cli = Join-Path $InstallDir "cli.cjs"
& node $cli init --hub $HubUrl | Out-Null

# cod-worker.cmd shim so "cod-worker ..." works from a terminal in the app folder
"@echo off`r`nnode `"%~dp0cli.cjs`" %*" | Set-Content -Encoding ASCII (Join-Path $InstallDir "cod-worker.cmd")

$startup = [Environment]::GetFolderPath("Startup")
$lnkPath = Join-Path $startup "Compute on Demand worker.lnk"
$shell = New-Object -ComObject WScript.Shell
$lnk = $shell.CreateShortcut($lnkPath)
if ($Headless) {
  $lnk.TargetPath = "wscript.exe"
  $lnk.Arguments = "`"$InstallDir\windows\run-hidden.vbs`" `"$cli`""
} else {
  $lnk.TargetPath = "powershell.exe"
  $lnk.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$InstallDir\windows\tray.ps1`""
}
$lnk.WorkingDirectory = $InstallDir
$lnk.Save()

Write-Host ""
Write-Host "Installed to $InstallDir (data: $env:LOCALAPPDATA\ComputeOnDemand)."
Write-Host "Next steps (in a terminal):"
Write-Host "  cd `"$InstallDir`""
Write-Host "  .\cod-worker detect                       # check GPUs, ComfyUI, LM Studio"
Write-Host "  .\cod-worker consent                      # PC owner: approve limits, set owner passphrase"
Write-Host "  .\cod-worker register --create-account --wallet 0xYourBaseAddress"
Write-Host "Then sign out/in, or start now: double-click the shortcut in $startup"
