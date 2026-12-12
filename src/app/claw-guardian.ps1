# Genspark Claw guardian launcher
# Since 0.1.789 the app exits when its stdin pipe hits EOF.
# This process keeps stdin/stdout/stderr pipes open for the child's lifetime.
$ClawExe = 'D:\software\GenClaw\Genspark Claw\Genspark Claw.exe'
$LogDir = Join-Path $env:LOCALAPPDATA 'ClawStudio'
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $ClawExe
$psi.RedirectStandardInput = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$p = New-Object System.Diagnostics.Process
$p.StartInfo = $psi
[void]$p.Start()
"guardian: started claw pid=$($p.Id) at $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')" | Out-File -Encoding ascii -Append (Join-Path $LogDir 'guardian.log')
$p.WaitForExit()
"guardian: claw exited code=$($p.ExitCode) at $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')" | Out-File -Encoding ascii -Append (Join-Path $LogDir 'guardian.log')
