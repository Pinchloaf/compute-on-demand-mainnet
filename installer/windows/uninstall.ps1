<#
Compute on Demand - uninstall (run by "Uninstall Compute on Demand" in the Start menu, from a copy in %TEMP%).
  1. stops the seller (and closes LM Studio's compute-on-demand server and the tray)
  2. removes the compute-on-demand entry from LM Studio's mcp.json (your other servers stay; an entry that was
     there before the install is put back)
  3. removes the start-at-login shortcuts and the Start menu folder
  4. deletes the app folder
Your wallets, consent and settings (%USERPROFILE%\.compute-on-demand) are KEPT unless you type DELETE when asked.
#>
param([string]$AppDir = "$env:LOCALAPPDATA\ComputeOnDemand\app", [switch]$Yes, [switch]$DeleteWallets)
$ErrorActionPreference = "Continue"
$AppDir = (Resolve-Path -LiteralPath $AppDir -ErrorAction SilentlyContinue).Path
if (-not $AppDir -or -not (Test-Path (Join-Path $AppDir "node\src\easy\cli.js"))) { Write-Host "Compute on Demand is not installed in that folder."; exit 1 }
$data = if ($env:COD_EASY_HOME) { $env:COD_EASY_HOME } else { Join-Path $env:USERPROFILE ".compute-on-demand" }
$easy = Join-Path $AppDir "node\src\easy\cli.js"
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
Write-Host "=== Uninstall Compute on Demand ===" -ForegroundColor Cyan
if (-not $Yes) { $a = Read-Host "Remove Compute on Demand from this PC? [y/N]"; if ($a -notmatch '^[Yy]') { Write-Host "Nothing changed."; exit 0 } }

# 1. stop the seller, then anything still running from the app folder (LM Studio's MCP server, the tray)
if ($node) { & $node $easy stop | Out-Null; Start-Sleep -Seconds 6 }
$autostart = Join-Path $AppDir "installer\windows\autostart.ps1"
if (-not (Test-Path $autostart)) { $autostart = Join-Path $env:TEMP "cod-autostart.ps1" }
if (Test-Path $autostart) { & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $autostart -Disable | Out-Null }
$needle = $AppDir.ToLower()
$parentPid = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID" -ErrorAction SilentlyContinue).ParentProcessId
Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessId -ne $PID -and $_.ProcessId -ne $parentPid -and $_.CommandLine -and $_.CommandLine.ToLower().Contains($needle) -and $_.Name -in @("node.exe", "wscript.exe", "powershell.exe") } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

# 2. LM Studio's mcp.json
if ($node) { $r = & $node $easy disconnect 2>&1 | Out-String; Write-Host "LM Studio: compute-on-demand entry removed from mcp.json (other servers kept)" }

# 3. shortcuts
Remove-Item -Recurse -Force -ErrorAction SilentlyContinue (Join-Path ([Environment]::GetFolderPath("Programs")) "Compute on Demand")
Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path ([Environment]::GetFolderPath("Startup")) "Compute on Demand seller.lnk"), (Join-Path ([Environment]::GetFolderPath("Startup")) "Compute on Demand tray.lnk")

# 4. app folder
Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $AppDir
if (Test-Path $AppDir) { Write-Host "Some files in $AppDir are still in use; restart the PC and delete the folder." -ForegroundColor Yellow } else { Write-Host "App removed." -ForegroundColor Green }
$parent = Split-Path -Parent $AppDir
if ((Test-Path $parent) -and -not (Get-ChildItem $parent -Force | Select-Object -First 1)) { Remove-Item -Force $parent -ErrorAction SilentlyContinue }

# 5. wallets: kept unless the owner really wants them gone
if (Test-Path $data) {
  Write-Host ""
  Write-Host "Your wallets and settings are kept in: $data" -ForegroundColor Yellow
  Write-Host "WARNING: deleting them destroys the wallet keys. Any test USDC/ETH still in them is lost for good unless you"
  Write-Host "withdrew it to your payout address first. Reinstalling later picks the kept wallets up again."
  $del = if ($DeleteWallets) { "DELETE" } elseif ($Yes) { "" } else { Read-Host "Type DELETE to delete the wallets too, or press Enter to keep them" }
  if ($del -ceq "DELETE") { Remove-Item -Recurse -Force $data; Write-Host "Wallets and settings deleted." } else { Write-Host "Wallets kept." }
}
Write-Host "Uninstalled. Restart LM Studio so it forgets the compute-on-demand tools."
