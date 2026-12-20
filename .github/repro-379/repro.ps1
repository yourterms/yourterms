$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$from = if ($env:FROM) { $env:FROM } else { '2026.12.1' }
$to = if ($env:TO) { $env:TO } else { '2026.12.2' }
$log = Join-Path $env:RUNNER_TEMP 'repro'
New-Item -ItemType Directory -Force $log | Out-Null
. "$PSScriptRoot\native.ps1"
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
function Note($s) { $line = "$((Get-Date).ToString('HH:mm:ss.fff')) $s"; Write-Host $line; Add-Content "$log\steps.log" $line }
function Shot($name) {
  try {
    $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bmp = New-Object Drawing.Bitmap $b.Width, $b.Height
    $g = [Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($b.Location, [Drawing.Point]::Empty, $b.Size)
    $bmp.Save("$log\$name.png")
  } catch { Note "screenshot $name failed: $_" }
}

Note "os $([Environment]::OSVersion.VersionString) ps $($PSVersionTable.PSVersion) user=$env:USERNAME interactive=$([Environment]::UserInteractive) session=$((Get-Process -Id $PID).SessionId) myjob=$([Native]::MyJob())"
whoami /all > "$log\whoami.txt"
cmd /c "query user" > "$log\sessions.txt" 2>&1
Get-Process explorer -ErrorAction SilentlyContinue | Format-Table Id, SessionId, Path | Out-String | Add-Content "$log\steps.log"
Get-MpComputerStatus -ErrorAction SilentlyContinue | Format-List AMServiceEnabled, AntivirusEnabled, RealTimeProtectionEnabled, OnAccessProtectionEnabled > "$log\defender.txt"
Get-ItemProperty HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System | Format-List EnableLUA, ConsentPromptBehaviorAdmin, PromptOnSecureDesktop > "$log\uac.txt"
Get-ItemProperty HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy -ErrorAction SilentlyContinue | Format-List * > "$log\smart-app-control.txt"

$stop = "$log\stop"
$tracer = Start-Process powershell -ArgumentList '-NoProfile', '-File', "$PSScriptRoot\trace.ps1", "$log\trace.log", $stop -PassThru -WindowStyle Hidden
for ($i = 0; $i -lt 60 -and -not (Select-String -Path "$log\trace.log" -Pattern 'tracer up' -Quiet -ErrorAction SilentlyContinue); $i++) { Start-Sleep 1 }
Note "tracer pid $($tracer.Id)"

Invoke-WebRequest https://download.sysinternals.com/files/Handle.zip -OutFile "$env:RUNNER_TEMP\Handle.zip"
Expand-Archive "$env:RUNNER_TEMP\Handle.zip" "$env:RUNNER_TEMP\handle" -Force
$handle = "$env:RUNNER_TEMP\handle\handle64.exe"

$setup = "$env:RUNNER_TEMP\YourTerms-Setup-$from-x64.exe"
Invoke-WebRequest "https://github.com/yourterms/yourterms/releases/download/v$from/YourTerms-Setup-$from-x64.exe" -OutFile $setup
$p = Start-Process $setup -ArgumentList '/S' -Wait -PassThru
Note "installed $from with /S: exit $($p.ExitCode)"
$dir = "$env:LOCALAPPDATA\Programs\YourTerms"
$exe = "$dir\YourTerms.exe"
Note "exe version $((Get-Item $exe).VersionInfo.ProductVersion)"

# Started as the Start menu shortcut starts it (working folder the install folder), through the
# shell, with DevTools on.
$lnk = "$env:RUNNER_TEMP\YourTerms-debug.lnk"
$s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
$s.TargetPath = $exe; $s.Arguments = '--remote-debugging-port=9222'; $s.WorkingDirectory = $dir; $s.Save()
if ($env:LAUNCH -eq 'direct' -or -not (Get-Process explorer -ErrorAction SilentlyContinue)) {
  Note "launching directly"
  Start-Process $exe -ArgumentList '--remote-debugging-port=9222' -WorkingDirectory $dir
} else {
  Note "launching through explorer"
  Start-Process explorer.exe -ArgumentList "`"$lnk`""
}
$cdp = Start-Process node -ArgumentList "$PSScriptRoot\cdp.mjs", 9222, $to -RedirectStandardOutput "$log\cdp.log" -RedirectStandardError "$log\cdp.err" -PassThru -NoNewWindow
Start-Sleep 5
Shot 'started'

function Snapshot {
  Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'YourTerms*' -or $_.CommandLine -like '*YOURTERMS_PID*' } |
    ForEach-Object { "pid=$($_.ProcessId) ppid=$($_.ParentProcessId) $([Native]::InJob([int]$_.ProcessId)) $($_.Name) $($_.CommandLine)" } | Sort-Object
}
$last = ''
$closedAt = $null
$end = (Get-Date).AddSeconds(420)
while ((Get-Date) -lt $end) {
  $now = (Snapshot) -join "`n"
  if ($now -ne $last) { Note "processes:`n$now"; $last = $now }
  if ($cdp.HasExited -and -not $closedAt) { $closedAt = Get-Date; Note "driver exited $($cdp.ExitCode)"; Shot 'closed' }
  if ($closedAt) {
    & $handle -accepteula -nobanner $dir 2>&1 | Where-Object { $_ -match 'pid:' } | ForEach-Object { Add-Content "$log\handles.log" "$((Get-Date).ToString('HH:mm:ss.fff')) $_" }
    if (((Get-Date) - $closedAt).TotalSeconds -gt 120) { break }
  }
  Start-Sleep -Milliseconds 500
}
Shot 'end'
Note "exe version after: $((Get-Item $exe -ErrorAction SilentlyContinue).VersionInfo.ProductVersion)"
Note "registered: $((Get-ItemProperty HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\YourTerms -ErrorAction SilentlyContinue).DisplayVersion)"
Note "install folder: $((Get-ChildItem $dir -ErrorAction SilentlyContinue | ForEach-Object Name) -join ', ')"
Note "files: $((Get-ChildItem $dir -Recurse -File -ErrorAction SilentlyContinue | Measure-Object).Count)"
Note "processes at end:`n$((Snapshot) -join "`n")"
Get-Process | Where-Object MainWindowTitle | Format-Table Id, ProcessName, MainWindowTitle | Out-String | Add-Content "$log\steps.log"
$profile = "$env:APPDATA\YourTerms"
Get-ChildItem "$profile\Updates" -Recurse -ErrorAction SilentlyContinue | Format-Table FullName, Length, LastWriteTime | Out-String | Add-Content "$log\steps.log"
Get-Content "$profile\updates.json" -ErrorAction SilentlyContinue | Add-Content "$log\steps.log"
Get-WinEvent -FilterHashtable @{ LogName = 'Application'; StartTime = (Get-Date).AddMinutes(-15) } -ErrorAction SilentlyContinue |
  Where-Object { $_.LevelDisplayName -ne 'Information' -or $_.ProviderName -match 'Error|WER' } |
  Format-List TimeCreated, ProviderName, Id, Message | Out-File "$log\events.txt"
New-Item $stop | Out-Null
Start-Sleep 3
Get-Process YourTerms -ErrorAction SilentlyContinue | Stop-Process -Force
