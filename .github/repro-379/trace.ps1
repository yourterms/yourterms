# Logs every process start and stop on the machine, with exit codes, until $args[1] exists.
$out = $args[0]
$stop = $args[1]
. "$PSScriptRoot\native.ps1"
Register-WmiEvent -Query "SELECT * FROM Win32_ProcessStartTrace" -SourceIdentifier start | Out-Null
Register-WmiEvent -Query "SELECT * FROM Win32_ProcessStopTrace" -SourceIdentifier stop | Out-Null
"$((Get-Date).ToString('HH:mm:ss.fff')) tracer up" | Add-Content $out
while (-not (Test-Path $stop)) {
  $e = Wait-Event -Timeout 1
  if (-not $e) { continue }
  Remove-Event -EventIdentifier $e.EventIdentifier
  $n = $e.SourceEventArgs.NewEvent
  $t = (Get-Date).ToString('HH:mm:ss.fff')
  if ($e.SourceIdentifier -eq 'start') {
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($n.ProcessID)" -ErrorAction SilentlyContinue
    $job = [Native]::InJob([int]$n.ProcessID)
    "$t START pid=$($n.ProcessID) ppid=$($n.ParentProcessID) session=$($n.SessionID) $job name=$($n.ProcessName) cmd=$($p.CommandLine)" | Add-Content $out
  } else {
    "$t STOP  pid=$($n.ProcessID) ppid=$($n.ParentProcessID) name=$($n.ProcessName) exit=$($n.ExitStatus)" | Add-Content $out
  }
}
