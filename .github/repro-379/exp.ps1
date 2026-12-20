$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$out = Join-Path $env:RUNNER_TEMP 'exp'
New-Item -ItemType Directory -Force $out | Out-Null
$work = Join-Path $env:RUNNER_TEMP 'electron-exp'
New-Item -ItemType Directory -Force $work | Out-Null
Push-Location $work
npm install --no-save --no-audit --no-fund electron@45.6.2 2>&1 | Select-Object -Last 3
node node_modules/electron/install.js 2>&1 | Select-Object -Last 3
Pop-Location
$electron = "$work\node_modules\electron\dist\electron.exe"
$app = "$PSScriptRoot\exp"
$stop = "$out\stop"
Start-Process powershell -ArgumentList '-NoProfile', '-File', "$PSScriptRoot\trace.ps1", "$out\trace.log", $stop -WindowStyle Hidden
Start-Sleep 5
$env:EXP_OUT = $out
if ($env:LAUNCH -eq 'explorer') {
  $lnk = "$env:RUNNER_TEMP\exp.lnk"
  $s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
  $s.TargetPath = $electron; $s.Arguments = "`"$app`" `"$out`""; $s.WorkingDirectory = $app; $s.Save()
  Start-Process explorer.exe -ArgumentList "`"$lnk`""
} else {
  Start-Process $electron -ArgumentList "`"$app`"", "`"$out`""
}
Start-Sleep 35
New-Item $stop | Out-Null
foreach ($f in Get-ChildItem $out -Filter *.txt) { "== $($f.Name)"; Get-Content $f.FullName }
foreach ($f in Get-ChildItem $out -Filter *.beat) { "== $($f.Name) last $(Get-Content $f.FullName)" }
Select-String -Path "$out\trace.log" -Pattern 'electron|powershell' | ForEach-Object { $_.Line.Substring(0, [Math]::Min(220, $_.Line.Length)) }
