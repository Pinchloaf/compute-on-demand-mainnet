<#
Compute on Demand - release check (sec-2 #8), dot-sourced by install.ps1.
The release zip carries MANIFEST.sha256 ("<sha256>  <path>" for every other file, made by scripts/build-release.mjs).
install.ps1 checks the staged copy of the app against it before installing, refuses on any changed, added or missing
file, and removes the "downloaded from the internet" mark only from the files that matched.
Limits: the manifest travels inside the zip, so it catches damage and changed files, not a re-built zip with a new
manifest; compare the manifest hash the installer prints with the published .sha256 file. These scripts are not
Authenticode-signed (that is a separate decision: see docs/release-signing.md).
#>
function Read-CodManifest([string]$Path) {
  $m = @{}
  foreach ($l in [IO.File]::ReadAllLines($Path)) {
    if (-not $l) { continue }
    if ($l -notmatch '^([0-9a-f]{64})  (.+)$') { throw "bad manifest line: $l" }
    $h = $Matches[1]; $p = $Matches[2]
    if ($p.StartsWith('/') -or (($p -split '/') -contains '..') -or $p.Contains('\') -or $p.Contains(':')) { throw "bad manifest path: $p" }
    $m[$p] = $h
  }
  return $m
}
# $Dir: the staged app. $Items: the top-level items install.ps1 copies (manifest entries outside them are not expected there).
# $Alias: staged path -> manifest path, for a file copied under another name. Returns the verified paths relative to $Dir;
# throws with every modified, unexpected or missing file.
# Every file under $Root as @(fullPath, "relative/path"). Relative paths are built from names while walking, never by cutting
# a prefix off FullName: a short 8.3 path (C:\Users\PINCHL~1\...) and its long form have different lengths.
function Get-CodFiles([string]$Root) {
  $out = New-Object System.Collections.Generic.List[object]
  $stack = New-Object System.Collections.Stack
  $stack.Push(@((Get-Item -LiteralPath $Root -Force).FullName, ""))
  while ($stack.Count -gt 0) {
    $pair = $stack.Pop()
    foreach ($c in Get-ChildItem -LiteralPath $pair[0] -Force) {
      $r = if ($pair[1]) { $pair[1] + "/" + $c.Name } else { $c.Name }
      if ($c.PSIsContainer) { $stack.Push(@($c.FullName, $r)) } else { $out.Add(@($c.FullName, $r)) }
    }
  }
  return ,$out
}
function Confirm-CodRelease([string]$Dir, [hashtable]$Manifest, [string[]]$Items, [hashtable]$Alias = @{}) {
  $prefixes = @($Items | ForEach-Object { $_ -replace '\\', '/' })
  $expected = @{}
  foreach ($k in $Manifest.Keys) { foreach ($p in $prefixes) { if ($k -eq $p -or $k.StartsWith("$p/")) { $expected[$k] = $true; break } } }
  foreach ($a in $Alias.Keys) { $expected[$a] = $true }
  $bad = New-Object System.Collections.Generic.List[string]
  $ok = New-Object System.Collections.Generic.List[string]
  $seen = @{}
  $sha = [Security.Cryptography.SHA256]::Create() # (Get-FileHash per file took ~90 s for the ~8,000 files of node_modules)
  foreach ($f in (Get-CodFiles $Dir)) {
    $full = $f[0]; $rel = $f[1]
    $seen[$rel] = $true
    $key = if ($Alias.ContainsKey($rel)) { $Alias[$rel] } else { $rel }
    if (-not $Manifest.ContainsKey($key)) { $bad.Add("unexpected: $rel"); continue }
    $h = [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($full))).Replace("-", "").ToLowerInvariant()
    if ($h -ne $Manifest[$key]) { $bad.Add("modified: $rel") } else { $ok.Add($rel) }
  }
  foreach ($k in $expected.Keys) { if (-not $seen.ContainsKey($k)) { $bad.Add("missing: $k") } }
  if ($bad.Count -gt 0) {
    $nl = [Environment]::NewLine + "  "
    $more = if ($bad.Count -gt 20) { $nl + "... and $($bad.Count - 20) more" } else { "" }
    throw ("release files do not match MANIFEST.sha256:" + $nl + (($bad | Select-Object -First 20) -join $nl) + $more)
  }
  return ,$ok.ToArray()
}
function Test-CodZoneMark([string]$Path) { return [bool](Get-Item -LiteralPath $Path -Stream Zone.Identifier -ErrorAction SilentlyContinue) }

# Release signature: Ed25519 (mainnet launch choice; see Test-CodManifestSignatureEd25519) or
# S-02 (fix-ops-w1): ECDSA P-256 / SHA-256 signature (IEEE P1363 r||s, base64) over MANIFEST.sha256, made by
# scripts/security/release-signing.mjs. $PubKey = "P256:<x base64>:<y base64>" (pinned in install.ps1). .NET Framework 4.7+
# (Windows PowerShell 5.1) and PowerShell 7 both have ECDsa.Create(ECParameters). Returns $true only for a valid signature.
# Ed25519 release key ("ed25519:<base64url 32 bytes>"): checked by installer/windows/verify-manifest.mjs with Node.js
# (PowerShell 5.1 has no Ed25519). $true only when node exits 0.
function Test-CodManifestSignatureEd25519([string]$ManifestPath, [string]$SigPath, [string]$PubKey) {
  if ($PubKey -notmatch '^ed25519:[A-Za-z0-9_-]{43}$') { throw "bad pinned release key" }
  if (-not (Test-Path -LiteralPath $SigPath)) { return $false }
  $node = Get-Command node -ErrorAction SilentlyContinue
  if (-not $node) { return $false }
  $helper = Join-Path $PSScriptRoot "verify-manifest.mjs"
  if (-not (Test-Path -LiteralPath $helper)) { return $false }
  try {
    & $node.Source $helper $ManifestPath $SigPath $PubKey *> $null
    return ($LASTEXITCODE -eq 0)
  } catch { return $false }
}
function Test-CodManifestSignature([string]$ManifestPath, [string]$SigPath, [string]$PubKey) {
  if ($PubKey -like 'ed25519:*') { return (Test-CodManifestSignatureEd25519 -ManifestPath $ManifestPath -SigPath $SigPath -PubKey $PubKey) }
  if ($PubKey -notmatch '^P256:([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+)$') { throw "bad pinned release key" }
  if (-not (Test-Path -LiteralPath $SigPath)) { return $false }
  try {
    $sig = [Convert]::FromBase64String(((Get-Content -LiteralPath $SigPath -Raw) -as [string]).Trim())
    if ($sig.Length -ne 64) { return $false }
    $p = New-Object System.Security.Cryptography.ECParameters
    $p.Curve = [System.Security.Cryptography.ECCurve+NamedCurves]::nistP256
    $q = New-Object System.Security.Cryptography.ECPoint
    $q.X = [Convert]::FromBase64String($Matches[1])
    $q.Y = [Convert]::FromBase64String($Matches[2])
    $p.Q = $q
    $ec = [System.Security.Cryptography.ECDsa]::Create($p)
    $bytes = [System.IO.File]::ReadAllBytes($ManifestPath)
    return $ec.VerifyData($bytes, $sig, [System.Security.Cryptography.HashAlgorithmName]::SHA256)
  } catch { return $false }
}
