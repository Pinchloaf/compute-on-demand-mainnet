<#
Start-at-login for the Compute on Demand seller (per user, Startup folder; no admin, no scheduled task).
  -Enable   adds "Compute on Demand seller" (hidden, restarts the seller if it crashes, honours Stop) and
            "Compute on Demand tray" (status / pause / resume / start / stop), and starts both now
  -Disable  removes both shortcuts and closes the tray (the seller itself is stopped with "cli.js stop")
#>
param([switch]$Enable, [switch]$Disable, [string]$AppDir = (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)), [string]$DataDir = (Join-Path $env:USERPROFILE ".compute-on-demand"))
$ErrorActionPreference = "Stop"
$startup = [Environment]::GetFolderPath("Startup")
$sellerLnk = Join-Path $startup "Compute on Demand seller.lnk"
$trayLnk = Join-Path $startup "Compute on Demand tray.lnk"
$vbs = Join-Path $AppDir "installer\windows\seller-hidden.vbs"
$tray = Join-Path $AppDir "installer\windows\tray.ps1"
if ($Disable) {
  Remove-Item -Force -ErrorAction SilentlyContinue $sellerLnk, $trayLnk
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like "*ComputeOnDemand*tray.ps1*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Write-Output "start at login: off"
  exit 0
}
if (-not $Enable) { Write-Output "use -Enable or -Disable"; exit 1 }
$node = (Get-Command node).Source
$cli = Join-Path $AppDir "node\src\easy\cli.js"
$sh = New-Object -ComObject WScript.Shell
$l = $sh.CreateShortcut($sellerLnk)
$l.TargetPath = "wscript.exe"
$l.Arguments = "`"$vbs`" `"$node`" `"$cli`" `"$DataDir`""
$l.WorkingDirectory = $AppDir
$l.Description = "Compute on Demand seller (background)"
$l.Save()
$l = $sh.CreateShortcut($trayLnk)
$l.TargetPath = "powershell.exe"
$l.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$tray`" -Node `"$node`" -Cli `"$cli`" -DataDir `"$DataDir`""
$l.WorkingDirectory = $AppDir
$l.Description = "Compute on Demand tray icon"
$l.Save()
# start now (the seller exits at once if it is already running, stopped by the owner, or selling is off)
Start-Process -FilePath "wscript.exe" -ArgumentList "`"$vbs`" `"$node`" `"$cli`" `"$DataDir`"" -WindowStyle Hidden
$running = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like "*ComputeOnDemand*tray.ps1*" }
if (-not $running) { Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$tray`" -Node `"$node`" -Cli `"$cli`" -DataDir `"$DataDir`"" -WindowStyle Hidden }
Write-Output "start at login: on"
