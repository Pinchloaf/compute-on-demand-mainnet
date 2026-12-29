<#
Compute on Demand tray icon (started at login next to the hidden seller). It does not run the seller itself;
it shows its state and switches it with the same commands the LM Studio chat tools use:
Status / Pause / Resume / Start selling / Stop selling / Setup / Open log / Quit tray.
#>
param([string]$Node = "node", [string]$Cli, [string]$DataDir = (Join-Path $env:USERPROFILE ".compute-on-demand"))
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = "Continue"
if (-not $Cli) { $Cli = Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) "node\src\easy\cli.js" }
$env:COD_EASY_HOME = $DataDir
function Cod([string[]]$a) { & $Node $Cli @a 2>&1 | Out-String }
function Get-Status { try { (& $Node $Cli status --json 2>$null | Out-String) | ConvertFrom-Json } catch { $null } }

$icon = New-Object System.Windows.Forms.NotifyIcon
$icon.Icon = [System.Drawing.SystemIcons]::Application
$icon.Text = "Compute on Demand"
$icon.Visible = $true
$menu = New-Object System.Windows.Forms.ContextMenuStrip
$null = $menu.Items.Add("Status", $null, {
  $out = Cod @("status")
  if ($out.Length -gt 3000) { $out = $out.Substring(0, 3000) + "..." }
  [System.Windows.Forms.MessageBox]::Show($out, "Compute on Demand") | Out-Null
})
$null = $menu.Items.Add("Pause selling", $null, { Cod @("pause") | Out-Null })
$null = $menu.Items.Add("Resume selling", $null, { Cod @("resume") | Out-Null })
$null = $menu.Items.Add("Start selling", $null, {
  # clear pause / stop, then start the restarting hidden launcher (it exits at once if a seller already runs)
  Cod @("enable") | Out-Null
  $vbs = Join-Path $PSScriptRoot "seller-hidden.vbs"
  Start-Process -FilePath "wscript.exe" -ArgumentList "`"$vbs`" `"$Node`" `"$Cli`" `"$DataDir`"" -WindowStyle Hidden
})
$null = $menu.Items.Add("Stop selling", $null, { Cod @("stop") | Out-Null })
$null = $menu.Items.Add("-")
$null = $menu.Items.Add("Setup / owner settings", $null, { Start-Process -FilePath $Node -ArgumentList "`"$Cli`"", "setup" -WindowStyle Minimized })
$null = $menu.Items.Add("Open log", $null, { Start-Process notepad.exe (Join-Path $DataDir "seller\seller.log") })
$null = $menu.Items.Add("Quit tray (selling continues)", $null, { $icon.Visible = $false; [System.Windows.Forms.Application]::Exit() })
$icon.ContextMenuStrip = $menu

$tick = {
  $s = Get-Status
  $t = if (-not $s) { "status unavailable" } elseif ($s.mining -and $s.mining.enabled -and $s.mining.state -eq "paused_for_job") { "Paused for a job" } elseif ($s.mining -and $s.mining.enabled -and $s.mining.state -eq "resuming") { "Resuming miner" } elseif ($s.mining -and $s.mining.enabled -and $s.mining.state -eq "mining") { "Mining" + $(if ($null -ne $s.mining.jobsDoneToday) { "; jobs today " + $s.mining.jobsDoneToday } else { "" }) } elseif ($s.state -eq "paused_gaming") { "Paused: gaming" } elseif ($s.state -eq "earning") { "selling" + $(if ($s.modelsOffered.Count) { ": " + ($s.modelsOffered -join ", ") } else { "" }) } else { $s.state -replace "_", " " }
  $txt = "Compute on Demand: $t"
  $icon.Text = $txt.Substring(0, [Math]::Min(63, $txt.Length))
}
& $tick
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 15000
$timer.Add_Tick($tick)
$timer.Start()
[System.Windows.Forms.Application]::Run()
