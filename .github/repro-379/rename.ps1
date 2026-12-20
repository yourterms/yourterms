# Can a folder be moved while a program runs from it, or while a process works in it?
$ErrorActionPreference = 'Continue'
$base = Join-Path $env:RUNNER_TEMP 'rename'
function Try-Move($label) {
  try { Rename-Item "$base\app" 'app.old' -ErrorAction Stop; "$label -> moved"; Rename-Item "$base\app.old" 'app' }
  catch { "$label -> refused: $($_.Exception.Message)" }
}
New-Item -ItemType Directory -Force "$base\app\sub" | Out-Null
Copy-Item "$env:WINDIR\System32\ping.exe" "$base\app\sub\ping.exe"
Try-Move 'nothing running'
$p = Start-Process "$base\app\sub\ping.exe" -ArgumentList '-n', '30', '127.0.0.1' -PassThru -WindowStyle Hidden
Start-Sleep 1
Try-Move 'a program running from a subfolder'
Stop-Process $p -Force; $p.WaitForExit()
Try-Move 'after it ended'
$q = Start-Process cmd.exe -ArgumentList '/c', 'ping -n 30 127.0.0.1 >nul' -WorkingDirectory "$base\app\sub" -PassThru -WindowStyle Hidden
Start-Sleep 1
Try-Move 'a process working in a subfolder'
Stop-Process $q -Force
$f = [System.IO.File]::Open("$base\app\sub\ping.exe", 'Open', 'Read', 'ReadWrite, Delete')
Try-Move 'a file open with delete sharing'
$f.Close()
