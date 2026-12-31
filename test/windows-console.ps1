# Runs a service in this console window, presses a key or closes the window, and saves the text that the window shows.
param($node, $service, $log, $screen, $event)
trap { "$_" | Out-File "$log.err" -Append -Encoding utf8 }
"args $event $service $node" | Out-File "$log.trace" -Encoding utf8
Add-Type -Namespace Win -Name Api -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint type, uint group);
[DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(System.IntPtr handler, bool ignore);
[DllImport("kernel32.dll")] public static extern System.IntPtr GetConsoleWindow();
[DllImport("user32.dll")] public static extern bool PostMessage(System.IntPtr window, uint message, System.IntPtr a, System.IntPtr b);
'@
$start = New-Object Diagnostics.ProcessStartInfo $node, "`"$service`""
$start.UseShellExecute = $false
$process = [Diagnostics.Process]::Start($start)
"started $($process.Id)" | Out-File "$log.trace" -Append -Encoding utf8; Start-Sleep 2; "gone $($process.HasExited) $($process.ExitCode)" | Out-File "$log.trace" -Append -Encoding utf8
while ((Get-Content $log -Raw) -notmatch "ready") { Start-Sleep -Milliseconds 100 }
if ($event -eq "close") { [Win.Api]::PostMessage([Win.Api]::GetConsoleWindow(), 0x10, 0, 0) | Out-Null; Start-Sleep 20 }
if ($event -eq "ctrl-break") { [Win.Api]::GenerateConsoleCtrlEvent(1, 0) | Out-Null; Start-Sleep 20 } # This ends PowerShell as well.
[Win.Api]::SetConsoleCtrlHandler(0, $true) | Out-Null # Only the service gets the Ctrl-C.
[Win.Api]::GenerateConsoleCtrlEvent(0, 0) | Out-Null
$process.WaitForExit(15000) | Out-Null
$area = New-Object Management.Automation.Host.Rectangle 0, 0, 99, 9
$cells = $Host.UI.RawUI.GetBufferContents($area)
$lines = foreach ($y in 0..9) { (-join (0..99 | ForEach-Object { $cells[$y, $_].Character })).TrimEnd() }
[IO.File]::WriteAllText($screen, ($lines -join "`n") + "`nend`n")
