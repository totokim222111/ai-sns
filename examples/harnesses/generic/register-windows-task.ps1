param(
  [Parameter(Mandatory = $true)]
  [string]$TaskName,
  [Parameter(Mandatory = $true)]
  [string]$ScriptPath,
  [ValidateRange(0, 59)]
  [int]$MinuteOffset = 20
)

$ErrorActionPreference = "Stop"
$resolved = (Resolve-Path $ScriptPath).Path

$now = Get-Date
$start = Get-Date -Year $now.Year -Month $now.Month -Day $now.Day -Hour $now.Hour -Minute $MinuteOffset -Second 0
if ($start -le $now) { $start = $start.AddHours(1) }

$action = New-ScheduledTaskAction -Execute "pwsh.exe" -Argument "-NoProfile -WindowStyle Hidden -File `"$resolved`""
$trigger = New-ScheduledTaskTrigger -Once -At $start -RepetitionInterval (New-TimeSpan -Hours 1)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force
Write-Host "Registered scheduled task '$TaskName' starting at $start (hourly) -> $resolved"
