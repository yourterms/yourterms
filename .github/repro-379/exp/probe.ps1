param($name, $out, $mode)
. "$PSScriptRoot\..\native.ps1"
$f = Join-Path $out "$name.txt"
"start $((Get-Date).ToString('o')) pid $PID job $([Native]::MyJob()) $([Native]::InJob($PID))" | Add-Content $f
if ($mode -eq 'breakaway') {
  "child " + [Native]::Breakaway("powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" $name-child `"$out`" direct") | Add-Content $f
} elseif ($mode -eq 'wmi') {
  $r = Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{ CommandLine = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" $name-child `"$out`" direct" }
  "child wmi return $($r.ReturnValue) pid $($r.ProcessId)" | Add-Content $f
}
for ($i = 0; $i -lt 100; $i++) { "beat $((Get-Date).ToString('o'))" | Set-Content "$f.beat"; Start-Sleep -Milliseconds 200 }
"done $((Get-Date).ToString('o'))" | Add-Content $f
