<#
.SYNOPSIS
  Start llama.cpp's ggml-rpc-server on a Windows LAN or Tailscale worker.
.DESCRIPTION
  rpc-server is UNAUTHENTICATED and has had RCE CVEs (use llama.cpp >= b8492).
  This script refuses 0.0.0.0, public IPs, and hostnames. It only allows private LAN IPs
  (10.x, 172.16-31.x, 192.168.x, 127.x) and Tailscale CGNAT IPs (100.64.0.0/10, i.e. 100.64.x - 100.127.x).
.EXAMPLE
  .\start-rpc-worker.ps1 -RpcBin "C:\llama\ggml-rpc-server.exe" -RpcHost "192.168.1.50" -Supervise
.EXAMPLE
  .\start-rpc-worker.ps1 -RpcBin "C:\llama\ggml-rpc-server.exe" -RpcHost "100.118.105.53" -Supervise
#>
param(
  [string]$RpcBin = $env:RPC_BIN,
  [string]$RpcHost = $env:RPC_HOST,
  [int]$RpcPort = $(if ($env:RPC_PORT) { [int]$env:RPC_PORT } else { 50052 }),
  [int]$Threads = $(if ($env:THREADS) { [int]$env:THREADS } else { [Math]::Max(1, [Environment]::ProcessorCount) }),
  [string]$Cache = $(if ($env:LLAMA_CACHE) { $env:LLAMA_CACHE } else { Join-Path $env:USERPROFILE "cod-cluster\rpc-cache" }),
  [switch]$Supervise
)
$ErrorActionPreference = "Stop"

if (-not $RpcBin) { throw "Set -RpcBin (or RPC_BIN env var) to the ggml-rpc-server.exe path." }
if (-not (Test-Path -LiteralPath $RpcBin)) { throw "rpc-server binary not found: $RpcBin" }
if (-not $RpcHost) { throw "Set -RpcHost (or RPC_HOST env var) to this PC's private LAN or Tailscale IP." }
if ($RpcHost.Trim() -eq "0.0.0.0" -or $RpcHost.Trim() -eq "::") { throw "Refusing to bind rpc-server to all interfaces." }

# -cnotmatch: case-sensitive; \A...\z: unlike ^...$, \z does not match before a trailing newline
if ($RpcHost -cnotmatch '\A(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\z') {
  throw "RpcHost '$RpcHost' must be a private LAN or Tailscale IPv4 address (hostnames and public IPs are refused)."
}
$a = [int]$Matches[1]; $b = [int]$Matches[2]; $c = [int]$Matches[3]; $d = [int]$Matches[4]
if ($a -gt 255 -or $b -gt 255 -or $c -gt 255 -or $d -gt 255) {
  throw "RpcHost '$RpcHost' is not a valid IPv4 address."
}
$allowed = ($a -eq 127) -or ($a -eq 10) -or ($a -eq 192 -and $b -eq 168) -or ($a -eq 172 -and $b -ge 16 -and $b -le 31) -or ($a -eq 100 -and $b -ge 64 -and $b -le 127)
if (-not $allowed) {
  throw "RpcHost '$RpcHost' must be a private LAN IP (10.x, 172.16-31.x, 192.168.x) or Tailscale IP (100.64.x-100.127.x)."
}
if ($Threads -lt 1 -or $Threads -gt 9999) { throw "Threads $Threads must be between 1 and 9999." }
if ($RpcPort -lt 1024 -or $RpcPort -gt 65535) { throw "RpcPort $RpcPort must be between 1024 and 65535." }

New-Item -ItemType Directory -Force -Path $Cache | Out-Null
$env:LLAMA_CACHE = $Cache

function Invoke-RpcWorker {
  & $RpcBin -H $RpcHost -p $RpcPort -t $Threads -c
  return $LASTEXITCODE
}

if ($Supervise) {
  while ($true) {
    $code = Invoke-RpcWorker
    Write-Warning "$(Get-Date -Format o) rpc-server exited ($code), restarting in 3s"
    Start-Sleep -Seconds 3
  }
} else {
  $code = Invoke-RpcWorker
  exit $code
}
