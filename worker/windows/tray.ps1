<#
Compute on Demand tray app: runs the worker hidden and shows a tray icon with
Status / Pause / Resume / Open log / Quit. Tooltip shows whether it is taking jobs.
#>
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = "Continue"
$app = Split-Path -Parent $PSScriptRoot
$cli = Join-Path $app "cli.cjs"
$dataDir = if ($env:COD_WORKER_HOME) { $env:COD_WORKER_HOME } else { Join-Path $env:LOCALAPPDATA "ComputeOnDemand" }
$script:proc = $null
$script:quitting = $false

function Start-Worker {
  if ($script:proc -and -not $script:proc.HasExited) { return }
  $script:proc = Start-Process -FilePath "node" -ArgumentList "`"$cli`"", "run" -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput (Join-Path $dataDir "worker.log") -RedirectStandardError (Join-Path $dataDir "worker.err.log")
}
function Read-State {
  try { Get-Content (Join-Path $dataDir "state.json") -Raw | ConvertFrom-Json } catch { $null }
}

$icon = New-Object System.Windows.Forms.NotifyIcon
$icon.Icon = [System.Drawing.SystemIcons]::Application
$icon.Text = "Compute on Demand: starting"
$icon.Visible = $true
$menu = New-Object System.Windows.Forms.ContextMenuStrip
$null = $menu.Items.Add("Status", $null, {
  $out = & node $cli status 2>&1 | Out-String
  if ($out.Length -gt 3000) { $out = $out.Substring(0, 3000) + "..." }
  [System.Windows.Forms.MessageBox]::Show($out, "Compute on Demand") | Out-Null
})
$null = $menu.Items.Add("Pause (stop taking jobs)", $null, { & node $cli pause --reason tray | Out-Null })
$null = $menu.Items.Add("Resume", $null, { & node $cli resume | Out-Null })
$null = $menu.Items.Add("Open log", $null, { Start-Process notepad.exe (Join-Path $dataDir "worker.log") })
$null = $menu.Items.Add("Open data folder", $null, { Start-Process explorer.exe $dataDir })
$null = $menu.Items.Add("Quit", $null, {
  $script:quitting = $true
  if ($script:proc -and -not $script:proc.HasExited) { Stop-Process -Id $script:proc.Id -Force }
  $icon.Visible = $false
  [System.Windows.Forms.Application]::Exit()
})
$icon.ContextMenuStrip = $menu

Start-Worker
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 10000
$timer.Add_Tick({
  $s = Read-State
  $ctl = try { Get-Content (Join-Path $dataDir "control.json") -Raw | ConvertFrom-Json } catch { $null }
  if (-not $script:quitting -and -not ($ctl -and $ctl.stopped) -and $script:proc -and $script:proc.HasExited) { Start-Worker }
  $t = if ($ctl -and $ctl.paused) { "paused" } elseif ($s -and $s.accepting) { "taking jobs" } elseif ($s) { "idle: $($s.reason)" } else { "starting" }
  $jobs = if ($s) { $s.jobsToday } else { 0 }
  $txt = "Compute on Demand: $t ($jobs jobs today)"
  $icon.Text = $txt.Substring(0, [Math]::Min(63, $txt.Length))
})
$timer.Start()
[System.Windows.Forms.Application]::Run()
