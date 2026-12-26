<#
Compute on Demand - Windows installer (per user, no admin rights needed). Base Sepolia TESTNET by default; the reviewed
mainnet release ships a network.json with "releaseChannel": "mainnet" (chain 8453).
Started by Install-ComputeOnDemand.cmd (double-click). Steps:
  1. Node.js 22+ (offers "winget install OpenJS.NodeJS.LTS" if missing; that one step may show a Windows admin prompt).
  2. Copies the app to %LOCALAPPDATA%\ComputeOnDemand\app. The release zip already contains node_modules (built for
     Windows x64 with --ignore-scripts), so nothing is downloaded from npm; a source checkout without node_modules
     runs "npm ci --omit=dev --ignore-scripts" once.
  3. Start menu: "Compute on Demand Setup" and "Uninstall Compute on Demand".
  4. Opens the one-screen setup page in your browser (enter your withdraw address, click Confirm; defaults are automatic).
Your wallets and settings live in %USERPROFILE%\.compute-on-demand and are kept on upgrade and (unless you choose
otherwise) on uninstall. Nothing here enables mainnet unless the release itself is the reviewed mainnet release.
#>
param(
  [string]$InstallDir = "$env:LOCALAPPDATA\ComputeOnDemand\app",
  [switch]$NoWizard,
  [switch]$Yes
)
$ErrorActionPreference = "Stop"
$src = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)   # folder holding Install-ComputeOnDemand.cmd, node\, worker\
function Say($t, $c = "Gray") { Write-Host $t -ForegroundColor $c }
Say ""
$codNet = $null
try { $codNet = Get-Content -LiteralPath (Join-Path $src "network.json") -Raw | ConvertFrom-Json } catch { }
$codMainnet = [bool]($codNet -and $codNet.releaseChannel -eq "mainnet" -and [int]$codNet.chainId -eq 8453)
if ($codMainnet) {
  Say "=== Compute on Demand installer (Base MAINNET: real USDC and Base ETH) ===" Yellow
  Say "Real money: only hold coins you can afford to lose, and keep more coins than you plan to spend." Yellow
  Say "Withdrawing / cashing out needs a tiny amount of Base ETH for gas." Yellow
} else {
  Say "=== Compute on Demand installer (test network) ===" Cyan
}
Say ""

# ---------------------------------------------------------------- 1. Node.js
function Get-NodeMajor {
  $n = Get-Command node -ErrorAction SilentlyContinue
  if (-not $n) { return 0 }
  try { return [int](((& node --version) -replace '^v', '') -split '\.')[0] } catch { return 0 }
}
function Refresh-Path { $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User") }
$major = Get-NodeMajor
if ($major -lt 22) {
  if ($major -gt 0) { Say "Node.js $major is installed, but version 22 or newer is needed." Yellow } else { Say "Node.js (version 22 or newer) is needed and was not found." Yellow }
  $winget = Get-Command winget -ErrorAction SilentlyContinue
  if (-not $winget) { Say "Install Node.js LTS from https://nodejs.org (Windows Installer), then double-click Install-ComputeOnDemand.cmd again." Red; exit 1 }
  $ans = if ($Yes) { "y" } else { Read-Host "Install Node.js LTS now with winget? Windows may ask for permission. [Y/n]" }
  if ($ans -and $ans -notmatch '^[Yy]') { Say "Install Node.js 22+ (winget install OpenJS.NodeJS.LTS), then run this installer again." Red; exit 1 }
  $verb = if ($major -gt 0) { "upgrade" } else { "install" }
  & winget $verb --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
  Refresh-Path
  $major = Get-NodeMajor
  if ($major -lt 22) { Say "Node.js 22+ is still not available in this window. Close it and double-click Install-ComputeOnDemand.cmd again." Red; exit 1 }
}
$node = (Get-Command node).Source
Say "Node.js $(& node --version) found: $node" Green

# ---------------------------------------------------------------- 2. copy the app
$items = @("node\src", "node\abi", "node\package.json", "node\package-lock.json", "node\node_modules", "worker\cli.cjs", "worker\lib", "worker\workflows", "hub\lib", "hub\pricing.json", "networks", "network.json", "installer\windows", "README-INSTALL.txt")
foreach ($req in @("node\src\easy\cli.js", "network.json", "networks")) { if (-not (Test-Path (Join-Path $src $req))) { Say "This folder is incomplete ($req missing). Extract the whole zip first, then run Install-ComputeOnDemand.cmd from the extracted folder." Red; exit 1 } }
$easy = Join-Path $InstallDir "node\src\easy\cli.js"
$wasRunning = $false
if (Test-Path $easy) {
  Say "Updating the existing installation..."
  try { $st = (& $node $easy status --json 2>$null | Out-String | ConvertFrom-Json); $wasRunning = [bool]$st.pid -and -not $st.stopped } catch { }
  if ($wasRunning) { & $node $easy stop | Out-Null; Start-Sleep -Seconds 6 }
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like "*ComputeOnDemand*tray.ps1*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}
$stage = "$InstallDir.new"
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
New-Item -ItemType Directory -Force -Path $stage | Out-Null
foreach ($it in $items) {
  $from = Join-Path $src $it
  if (-not (Test-Path $from)) { continue }
  $to = Join-Path $stage $it
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $to) | Out-Null
  Copy-Item -Recurse -Force -Path $from -Destination $to
}
Copy-Item -Force (Join-Path $src "installer\windows\Uninstall-ComputeOnDemand.cmd") (Join-Path $stage "Uninstall-ComputeOnDemand.cmd")
# sec-2 #8: check the staged copy against the zip's MANIFEST.sha256 before anything is installed or unblocked
. (Join-Path $PSScriptRoot "verify-release.ps1")
$manifestPath = Join-Path $src "MANIFEST.sha256"
# S-02 (fix-ops-w1): release signing key. Empty until the key holder is decided; once set, an unsigned or wrongly signed
# MANIFEST.sha256 is refused (a rebuilt zip with a regenerated manifest no longer passes).
# Accepts "ed25519:<base64url>" (checked with Node.js) or "P256:<x>:<y>".
# Pinned 2026-12-26: Darren's Ed25519 mainnet release key (private key held by Darren, outside the repo).
$CodReleasePubKey = "ed25519:a5w2JROBs4lX-r9boLaYtiB4BhCa9ClKY7SXa1_iYDo"
$verified = @()
if (Test-Path -LiteralPath $manifestPath) {
  if ($CodReleasePubKey) {
    if (-not (Test-CodManifestSignature -ManifestPath $manifestPath -SigPath (Join-Path $src "MANIFEST.sha256.sig") -PubKey $CodReleasePubKey)) {
      Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
      Say "MANIFEST.sha256.sig is missing or does not match the Compute on Demand release key. This zip was not made by the project. Nothing was installed." Red
      exit 1
    }
    Say "Release signature OK." Green
  } else {
    Say "Release signing is not switched on yet: checking files against the manifest only." Yellow
  }
  Say "Checking the app files against MANIFEST.sha256..."
  try {
    $manifest = Read-CodManifest $manifestPath
    $verified = Confirm-CodRelease -Dir $stage -Manifest $manifest -Items $items -Alias @{ "Uninstall-ComputeOnDemand.cmd" = "installer/windows/Uninstall-ComputeOnDemand.cmd" }
  } catch {
    Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
    Say $_.Exception.Message Red
    Say "The zip looks damaged or changed. Download it again (check its SHA-256), extract the whole zip and run the installer again. Nothing was installed." Red
    exit 1
  }
  $mh = (Get-FileHash -LiteralPath $manifestPath -Algorithm SHA256).Hash.ToLowerInvariant()
  Say "All $($verified.Count) files match. Manifest SHA-256: $mh (compare with the .sha256 file published with the zip)." Green
} elseif (Test-CodZoneMark (Join-Path $src "Install-ComputeOnDemand.cmd")) {
  Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
  Say "This downloaded copy has no MANIFEST.sha256, so its files cannot be checked. Download the official zip again. Nothing was installed." Red
  exit 1
} else {
  Say "Source checkout (no MANIFEST.sha256): files are not checked and nothing is unblocked." Yellow
}
if (-not (Test-Path (Join-Path $stage "node\node_modules"))) {
  # source checkout: install the locked dependencies once (no install scripts run: launch L-15)
  Say "Installing dependencies (one time)..."
  Push-Location (Join-Path $stage "node")
  try { & npm ci --omit=dev --ignore-scripts --no-audit --no-fund; if ($LASTEXITCODE -ne 0) { throw "npm ci failed" } } finally { Pop-Location }
}
if (Test-Path $InstallDir) {
  $old = "$InstallDir.old"
  if (Test-Path $old) { Remove-Item -Recurse -Force $old -ErrorAction SilentlyContinue }
  Rename-Item -Path $InstallDir -NewName (Split-Path -Leaf $old)
  Remove-Item -Recurse -Force $old -ErrorAction SilentlyContinue
}
Rename-Item -Path $stage -NewName (Split-Path -Leaf $InstallDir)
# files from a downloaded zip carry "downloaded from the internet" marks; drop them (so the background seller and tray start
# without prompts) only from the files that matched the manifest above
foreach ($rel in $verified) { Unblock-File -LiteralPath (Join-Path $InstallDir $rel) -ErrorAction SilentlyContinue }
Say "Installed to $InstallDir" Green

# ---------------------------------------------------------------- 3. Start menu
$programs = Join-Path ([Environment]::GetFolderPath("Programs")) "Compute on Demand"
New-Item -ItemType Directory -Force -Path $programs | Out-Null
$sh = New-Object -ComObject WScript.Shell
$l = $sh.CreateShortcut((Join-Path $programs "Compute on Demand Setup.lnk"))
$l.TargetPath = $node; $l.Arguments = "`"$easy`" setup"; $l.WorkingDirectory = $InstallDir; $l.WindowStyle = 7; $l.Description = "Set up Compute on Demand (LM Studio, wallets, buy/sell)"; $l.Save()
$l = $sh.CreateShortcut((Join-Path $programs "Uninstall Compute on Demand.lnk"))
$l.TargetPath = Join-Path $InstallDir "Uninstall-ComputeOnDemand.cmd"; $l.WorkingDirectory = $InstallDir; $l.Save()

# an existing setup keeps working: refresh LM Studio's entry (node path / app path) and the login launcher
$data = if ($env:COD_EASY_HOME) { $env:COD_EASY_HOME } else { Join-Path $env:USERPROFILE ".compute-on-demand" }
$settingsFile = Join-Path $data "settings.json"
if (Test-Path $settingsFile) {
  $s = Get-Content $settingsFile -Raw | ConvertFrom-Json
  if ($s.mcpJson) { & $node $easy connect | Out-Null }
  if ($s.autostart) { & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $InstallDir "installer\windows\autostart.ps1") -Enable -AppDir $InstallDir -DataDir $data | Out-Null }
  elseif ($wasRunning) { & $node $easy start | Out-Null }
}

# ---------------------------------------------------------------- 4. wizard
if ($NoWizard) { Say "Done. Open 'Compute on Demand Setup' from the Start menu to continue."; exit 0 }
Say ""
Say "Opening the setup page in your browser. Keep this window open until you click Finish there." Cyan
& $node $easy setup
exit 0
