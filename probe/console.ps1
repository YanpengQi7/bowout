param($node, $service, $log, $event, $stuck, $signals)
Add-Type -Namespace W -Name K -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint e, uint group);
[DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(System.IntPtr h, bool add);
[DllImport("kernel32.dll")] public static extern uint GetConsoleOutputCP();
[DllImport("kernel32.dll")] public static extern System.IntPtr GetConsoleWindow();
[DllImport("user32.dll")] public static extern bool PostMessage(System.IntPtr w, uint m, System.IntPtr a, System.IntPtr b);
'@
$s = New-Object Diagnostics.ProcessStartInfo $node, "`"$service`" `"$log`" $stuck $signals x"
$s.UseShellExecute = $false
$p = [Diagnostics.Process]::Start($s)
while (-not ((Test-Path $log) -and ((Get-Content $log -Raw) -match "ready"))) { Start-Sleep -Milliseconds 100 }
Start-Sleep -Milliseconds 300
[W.K]::SetConsoleCtrlHandler([IntPtr]::Zero, $true) | Out-Null
"$([DateTime]::UtcNow.ToString('mm:ss.fff')) send $event cp=$([W.K]::GetConsoleOutputCP()) window=$([W.K]::GetConsoleWindow())" | Out-File "$log.ps" -Encoding utf8
if ($event -eq "close") { [W.K]::PostMessage([W.K]::GetConsoleWindow(), 0x10, [IntPtr]::Zero, [IntPtr]::Zero) | Out-File "$log.ps" -Append -Encoding utf8 }
elseif ($event -eq "break") {
  # Ctrl-Break would end PowerShell, which cannot ignore it this way, so only the result in the file counts.
  [W.K]::GenerateConsoleCtrlEvent(1, 0) | Out-Null }
else { [W.K]::GenerateConsoleCtrlEvent(0, 0) | Out-Null }
$p.WaitForExit(15000) | Out-Null
$r = $Host.UI.RawUI
$b = $r.GetBufferContents((New-Object Management.Automation.Host.Rectangle 0, 0, 90, 14))
$out = for ($y = 0; $y -lt 14; $y++) { -join (0..89 | % { $b[$y, $_].Character }) }
"exit $($p.ExitCode)`n" + ($out -join "`n") | Out-File "$log.ps" -Append -Encoding utf8
