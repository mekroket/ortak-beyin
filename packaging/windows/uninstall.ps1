# Removes the OmniBase app (Settings > Apps > OmniBase > Uninstall).
# Notes in %USERPROFILE%\OmniBase are kept.
param([switch]$Quiet)

$ErrorActionPreference = 'SilentlyContinue'
$installDir = $PSScriptRoot
$dataHome = Join-Path $env:USERPROFILE 'OmniBase'

if (-not $Quiet) {
  Add-Type -AssemblyName System.Windows.Forms
  $msg = "Remove OmniBase from this computer?`n`nYour notes stay in $dataHome.`n`nOmniBase bu bilgisayardan kaldirilsin mi? Notlarin $dataHome klasorunde kalir."
  $answer = [System.Windows.Forms.MessageBox]::Show($msg, 'OmniBase', 'YesNo', 'Question')
  if ($answer -ne 'Yes') { exit 0 }
}

try { Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:3847/api/app/shutdown' -TimeoutSec 3 | Out-Null; Start-Sleep -Seconds 2 } catch { }
$runtimeNode = Join-Path $installDir 'runtime\node.exe'
Get-Process node | Where-Object { $_.Path -eq $runtimeNode } | Stop-Process -Force

foreach ($dir in @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop'))) {
  Remove-Item (Join-Path $dir 'OmniBase.lnk') -Force
}
$startupDir = [Environment]::GetFolderPath('Startup')
if ($startupDir) {
  Remove-Item (Join-Path $startupDir 'OmniBase-Server.lnk') -Force
}
Remove-Item 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\OmniBase' -Recurse -Force
Remove-Item 'HKCU:\Software\Classes\AppUserModelId\OmniBase.App' -Recurse -Force -ErrorAction SilentlyContinue

# This script lives inside the folder being removed: finish from a separate process.
$cmd = "Start-Sleep -Seconds 2; Remove-Item -LiteralPath '$installDir' -Recurse -Force"
Start-Process powershell.exe -WindowStyle Hidden -ArgumentList '-NoProfile', '-Command', $cmd

if (-not $Quiet) {
  [System.Windows.Forms.MessageBox]::Show("OmniBase was removed. Your notes are still in $dataHome.`n`nOmniBase kaldirildi. Notlarin hala $dataHome klasorunde.", 'OmniBase') | Out-Null
}
