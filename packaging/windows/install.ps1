# OmniBase Windows installer (runs from OmniBase-Setup.exe; no admin rights needed).
#
# 1. Stops a running OmniBase, so files can be replaced on update.
# 2. Copies the app to %LOCALAPPDATA%\Programs\OmniBase\app.
# 3. Downloads the official Node.js runtime from nodejs.org once and checks its
#    SHA-256 against the value pinned at build time.
# 4. Adds Start Menu and desktop shortcuts and an entry in Settings > Apps.
# Notes and settings live in %USERPROFILE%\OmniBase and are never touched here.

param(
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\OmniBase'),
  [string]$DataHome = (Join-Path $env:USERPROFILE 'OmniBase'),
  [string]$Payload = (Join-Path $PSScriptRoot 'app.zip'),
  [string]$StartMenuDir = [Environment]::GetFolderPath('Programs'),
  [string]$DesktopDir = [Environment]::GetFolderPath('Desktop'),
  [switch]$NoShortcuts,
  [switch]$NoRegistry,
  [switch]$NoLaunch,
  # Testing only: use a local Node.js zip and its SHA-256 instead of downloading.
  [string]$NodeZip = '',
  [string]$NodeZipSha256 = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$AppVersion = '__APP_VERSION__'
$NodeVersion = '__NODE_VERSION__'
$NodeSha256 = @{
  'x64'   = '__SHA_WIN_X64__'
  'arm64' = '__SHA_WIN_ARM64__'
}
$Port = 3847

function Say([string]$en, [string]$tr) {
  Write-Host "  $en" -ForegroundColor Gray
  Write-Host "  $tr" -ForegroundColor DarkGray
}

function Fail([string]$en, [string]$tr) {
  Write-Host ''
  Write-Host "  $en" -ForegroundColor Red
  Write-Host "  $tr" -ForegroundColor Red
  Write-Host ''
  if (-not $NoLaunch) { Read-Host '  Press Enter to close / Kapatmak icin Enter' | Out-Null }
  exit 1
}

Write-Host ''
Write-Host "  OmniBase $AppVersion" -ForegroundColor White
Write-Host '  ------------------------------------------------------------'

# 1. Stop a running copy (an update must be able to replace node.exe)
try {
  Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$Port/api/app/shutdown" -TimeoutSec 3 | Out-Null
  Say 'Stopping the running OmniBase...' 'Calisan OmniBase durduruluyor...'
  Start-Sleep -Seconds 2
} catch {
  # not running
}
$runtimeNode = Join-Path $InstallDir 'runtime\node.exe'
Get-Process node -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $runtimeNode } | Stop-Process -Force -ErrorAction SilentlyContinue

# 2. App files
Say 'Copying app files...' 'Uygulama dosyalari kopyalaniyor...'
Add-Type -AssemblyName System.IO.Compression.FileSystem
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$appDir = Join-Path $InstallDir 'app'
$staging = Join-Path $InstallDir 'app.new'
if (Test-Path $staging) { Remove-Item -Recurse -Force $staging }
try {
  [System.IO.Compression.ZipFile]::ExtractToDirectory($Payload, $staging)
} catch {
  Fail "Could not unpack the app: $($_.Exception.Message)" "Uygulama acilamadi: $($_.Exception.Message)"
}
if (Test-Path $appDir) { Remove-Item -Recurse -Force $appDir }
Move-Item $staging $appDir
Copy-Item (Join-Path $appDir 'packaging-windows\OmniBase.vbs') (Join-Path $InstallDir 'OmniBase.vbs') -Force
Copy-Item (Join-Path $appDir 'packaging-windows\uninstall.ps1') (Join-Path $InstallDir 'uninstall.ps1') -Force
Copy-Item (Join-Path $appDir 'desktop\app.ico') (Join-Path $InstallDir 'OmniBase.ico') -Force

# 3. Node.js runtime (private copy, official build, checked against the pinned hash)
$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } else { 'x64' }
$haveRuntime = $false
if (Test-Path $runtimeNode) {
  try { $haveRuntime = ((& $runtimeNode --version) -eq $NodeVersion) } catch { $haveRuntime = $false }
}
if (-not $haveRuntime) {
  $zipName = "node-$NodeVersion-win-$arch.zip"
  $expected = $NodeSha256[$arch]
  $tmpZip = Join-Path ([IO.Path]::GetTempPath()) $zipName
  if ($NodeZip) {
    Copy-Item $NodeZip $tmpZip -Force
    $expected = $NodeZipSha256
  } else {
    Say "Downloading Node.js $NodeVersion ($arch, about 35 MB) from nodejs.org..." "Node.js $NodeVersion ($arch, yaklasik 35 MB) nodejs.org'dan indiriliyor..."
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    try {
      Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/$NodeVersion/$zipName" -OutFile $tmpZip
    } catch {
      Fail "Download failed. Check your internet connection and run the installer again. ($($_.Exception.Message))" "Indirme basarisiz. Internet baglantini kontrol edip kurulumu tekrar calistir."
    }
  }
  $actual = (Get-FileHash -Algorithm SHA256 $tmpZip).Hash.ToLowerInvariant()
  if ($actual -ne $expected.ToLowerInvariant()) {
    Remove-Item $tmpZip -Force -ErrorAction SilentlyContinue
    Fail 'The downloaded Node.js file failed its security check (SHA-256 mismatch). Nothing was installed.' 'Indirilen Node.js dosyasi guvenlik kontrolunden gecemedi (SHA-256 uyusmuyor). Kurulum yapilmadi.'
  }
  Say 'Node.js verified (SHA-256).' 'Node.js dogrulandi (SHA-256).'
  $runtimeDir = Join-Path $InstallDir 'runtime'
  New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null
  $zip = [System.IO.Compression.ZipFile]::OpenRead($tmpZip)
  try {
    $entry = $zip.Entries | Where-Object { $_.FullName -match '^[^/\\]+[/\\]node\.exe$' } | Select-Object -First 1
    if (-not $entry) { Fail 'node.exe was not found in the Node.js package.' 'Node.js paketinde node.exe bulunamadi.' }
    [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $runtimeNode, $true)
  } finally {
    $zip.Dispose()
    Remove-Item $tmpZip -Force -ErrorAction SilentlyContinue
  }
}

# 4. Shortcuts (direct Microsoft-signed node.exe — Smart App Control safe) and Settings > Apps entry
$launcherJs = Join-Path $appDir 'desktop\launch-app.js'
$icon = Join-Path $InstallDir 'OmniBase.ico'
if (-not $NoShortcuts) {
  $shell = New-Object -ComObject WScript.Shell
  foreach ($dir in @($StartMenuDir, $DesktopDir)) {
    if (-not $dir) { continue }
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $lnk = $shell.CreateShortcut((Join-Path $dir 'OmniBase.lnk'))
    $lnk.TargetPath = $runtimeNode
    $lnk.Arguments = "--no-warnings `"$launcherJs`""
    $lnk.WorkingDirectory = $appDir
    $lnk.WindowStyle = 7
    $lnk.IconLocation = "$icon,0"
    $lnk.Description = 'OmniBase'
    $lnk.Save()
  }
  $startupDir = [Environment]::GetFolderPath('Startup')
  if ($startupDir) {
    New-Item -ItemType Directory -Force -Path $startupDir | Out-Null
    $bgLnk = $shell.CreateShortcut((Join-Path $startupDir 'OmniBase-Server.lnk'))
    $bgLnk.TargetPath = $runtimeNode
    $bgLnk.Arguments = "--no-warnings `"$launcherJs`" --server-only"
    $bgLnk.WorkingDirectory = $appDir
    $bgLnk.WindowStyle = 7
    $bgLnk.IconLocation = "$icon,0"
    $bgLnk.Description = 'OmniBase Background Server'
    $bgLnk.Save()
  }
}
if (-not $NoRegistry) {
  $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\OmniBase'
  New-Item -Path $key -Force | Out-Null
  $sizeKb = [int]((Get-ChildItem -Recurse -File $InstallDir | Measure-Object -Sum Length).Sum / 1KB)
  $uninstall = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $InstallDir 'uninstall.ps1')`""
  $values = @{
    DisplayName = 'OmniBase'
    DisplayVersion = $AppVersion
    Publisher = 'OmniBase'
    DisplayIcon = $icon
    InstallLocation = $InstallDir
    UninstallString = $uninstall
    QuietUninstallString = "$uninstall -Quiet"
    URLInfoAbout = 'https://omnibase.com.tr'
  }
  foreach ($name in $values.Keys) { Set-ItemProperty -Path $key -Name $name -Value $values[$name] }
  Set-ItemProperty -Path $key -Name NoModify -Value 1 -Type DWord
  Set-ItemProperty -Path $key -Name NoRepair -Value 1 -Type DWord
  Set-ItemProperty -Path $key -Name EstimatedSize -Value $sizeKb -Type DWord
}

New-Item -ItemType Directory -Force -Path $DataHome | Out-Null
Write-Host ''
Say "Installed. Your notes are kept in $DataHome" "Kuruldu. Notlarin su klasorde: $DataHome"

if (-not $NoLaunch) {
  Say 'Opening OmniBase...' 'OmniBase aciliyor...'
  $env:OMNIBASE_DATA_HOME = $DataHome
  & $runtimeNode --no-warnings $launcherJs
}
