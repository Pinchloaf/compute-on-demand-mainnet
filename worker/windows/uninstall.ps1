# Removes the Startup shortcut and the app folder. Keeps %LOCALAPPDATA%\ComputeOnDemand data
# (consent, credentials, logs) unless -RemoveData is given.
param([switch]$RemoveData)
$app = "$env:LOCALAPPDATA\ComputeOnDemand\app"
if (Test-Path "$app\cli.cjs") { & node "$app\cli.cjs" stop | Out-Null }
Get-Process powershell -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like "*ComputeOnDemand*tray.ps1*" } | Stop-Process -Force -ErrorAction SilentlyContinue
Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path ([Environment]::GetFolderPath("Startup")) "Compute on Demand worker.lnk")
Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $app
if ($RemoveData) { Remove-Item -Recurse -Force -ErrorAction SilentlyContinue "$env:LOCALAPPDATA\ComputeOnDemand" }
Write-Host "Uninstalled."
