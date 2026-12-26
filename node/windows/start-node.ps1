<#
Compute on Demand - starter node for Windows (bootstrap + circuit relay + read-only dashboard).

  powershell -ExecutionPolicy Bypass -File start-node.ps1
  powershell -ExecutionPolicy Bypass -File start-node.ps1 -Port 8787 -P2PPort 4001 -NoBrowser
  powershell -ExecutionPolicy Bypass -File start-node.ps1 -Bootstrap "/dns4/other.example/tcp/4001/p2p/12D3Koo..."

What it does:
  1. Checks Node.js 22+ (install with: winget install OpenJS.NodeJS.LTS).
  2. Installs the node's npm dependencies once (npm ci, into ..\node_modules).
  3. Uses %LOCALAPPDATA%\ComputeOnDemand\node as the node home (peer key, node.json, chain.json).
  4. Runs "cod-node starter": DHT server + gossip + circuit-relay v2 server, and a READ-ONLY
     dashboard on http://127.0.0.1:<Port> (localhost only; no admin actions, GET only).
  5. Opens the dashboard in your browser.

Networking: other nodes reach you on TCP <P2PPort> (default 4001). For nodes outside your LAN, allow
that port in Windows Firewall / forward it on your router, and set -Announce to your public address
(e.g. /ip4/203.0.113.5/tcp/4001). The dashboard port is never exposed (bound to 127.0.0.1).
Chain stats (jobs, volume, tips) appear once a chain.json for a TESTNET/local chain is in the node home.
Nothing here deploys contracts, holds keys for others or moves funds.
#>
param(
  [int]$Port = 8787,
  [int]$P2PPort = 4001,
  [string]$Bootstrap = "",
  [string]$Announce = "",
  [string]$NodeHome = "$env:LOCALAPPDATA\ComputeOnDemand\node",
  [switch]$NoRelay,
  [switch]$NoBrowser
)
$ErrorActionPreference = "Stop"

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Write-Host "Node.js 22+ is required. Install it with:  winget install OpenJS.NodeJS.LTS  then re-run this script."; exit 1 }
$ver = (& node --version).TrimStart("v").Split(".")[0]
if ([int]$ver -lt 22) { Write-Host "Node.js 22 or newer is required (found $(& node --version))."; exit 1 }

$nodeDir = Split-Path -Parent $PSScriptRoot   # ...\node
$cli = Join-Path $nodeDir "src\cli.js"
if (-not (Test-Path (Join-Path $nodeDir "node_modules\libp2p"))) {
  Write-Host "Installing dependencies (one time)..."
  Push-Location $nodeDir
  try {
    if (Test-Path (Join-Path $nodeDir "package-lock.json")) { & npm ci --omit=dev --ignore-scripts --no-audit --no-fund } else { & npm install --omit=dev --ignore-scripts --no-audit --no-fund }
    if ($LASTEXITCODE -ne 0) { throw "npm install failed" }
  } finally { Pop-Location }
}

New-Item -ItemType Directory -Force -Path $NodeHome | Out-Null
$env:COD_NODE_HOME = $NodeHome
$env:COD_LISTEN = "/ip4/0.0.0.0/tcp/$P2PPort"
if ($Bootstrap) { $env:COD_BOOTSTRAP = $Bootstrap }
if ($Announce) { $env:COD_ANNOUNCE = $Announce }

$cliArgs = @($cli, "starter", "--port", "$Port", "--host", "127.0.0.1")
if ($NoRelay) { $cliArgs += "--no-relay" }
$url = "http://127.0.0.1:$Port/"
Write-Host "Starting the Compute on Demand starter node (home: $NodeHome)"
Write-Host "Dashboard: $url   (read-only, this PC only)   Stop with Ctrl+C."
if (-not $NoBrowser) {
  # open the browser once the dashboard answers
  Start-Job -ScriptBlock {
    param($u)
    for ($i = 0; $i -lt 60; $i++) {
      try { Invoke-WebRequest -UseBasicParsing -Uri ($u + "api/state") -TimeoutSec 2 | Out-Null; Start-Process $u; break } catch { Start-Sleep -Seconds 1 }
    }
  } -ArgumentList $url | Out-Null
}
& node @cliArgs
