# OmniBase Windows installer (no admin rights, no unsigned .exe download)
#
#   irm https://omnibase.com.tr/install-win.ps1 | iex
#
# Downloads OmniBase-Windows-App.zip, checks its pinned SHA-256, installs into
# %LOCALAPPDATA%\Programs\OmniBase, downloads official Node.js once (SHA-256 checked),
# creates Start Menu + Desktop shortcuts, and opens OmniBase.
# Notes and settings live in %USERPROFILE%\OmniBase and are never touched.

function Install-OmniBase {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'

  $AppVersion = '1.1.13'
  $ZipSha256 = 'be2362449be9440199cec587bdc6818b89371726aa7057c99bc152a211909de9'
  $ChromeExtId = ''
  $NodeVersion = 'v24.24.0'
  $NodeSha256 = @{
    'x64'   = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
    'arm64' = 'e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f'
  }
  $Port = if ($env:OMNIBASE_PORT) { [int]$env:OMNIBASE_PORT } else { 3847 }
  $InstallDir = if ($env:OMNIBASE_INSTALL_DIR) { $env:OMNIBASE_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'Programs\OmniBase' }
  $DataHome = if ($env:OMNIBASE_DATA_HOME) { $env:OMNIBASE_DATA_HOME } else { Join-Path $env:USERPROFILE 'OmniBase' }
  $ZipUrl = if ($env:OMNIBASE_ZIP_URL) { $env:OMNIBASE_ZIP_URL } else { 'https://omnibase.com.tr/downloads/OmniBase-Windows-App.zip' }
  $LocalZip = $env:OMNIBASE_LOCAL_ZIP

  function Say([string]$en, [string]$tr) {
    Write-Host "  $en" -ForegroundColor Gray
    Write-Host "  $tr" -ForegroundColor DarkGray
  }

  Write-Host ''
  Write-Host "  OmniBase $AppVersion - Windows" -ForegroundColor White
  Write-Host '  ------------------------------------------------------------'

  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $tmpDir = Join-Path ([IO.Path]::GetTempPath()) ("omnibase-install-" + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
  $appZip = Join-Path $tmpDir 'OmniBase-Windows-App.zip'

  try {
    # 1. Download (or copy local) app payload and verify SHA-256
    if ($LocalZip -and (Test-Path $LocalZip)) {
      Copy-Item $LocalZip $appZip -Force
    } else {
      Say 'Downloading OmniBase...' 'OmniBase indiriliyor...'
      Invoke-WebRequest -UseBasicParsing -Uri $ZipUrl -OutFile $appZip
    }

    $actualZip = (Get-FileHash -Algorithm SHA256 $appZip).Hash.ToLowerInvariant()
    if ($actualZip -ne $ZipSha256.ToLowerInvariant()) {
      throw 'Download failed SHA-256 verification. Nothing was installed. / Indirilen dosya SHA-256 dogrulamasindan gecemedi.'
    }
    Say 'Verified (SHA-256).' 'Dogrulandi (SHA-256).'

    # 2. Stop running OmniBase so app files can be updated cleanly
    try {
      Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$Port/api/app/shutdown" -TimeoutSec 3 | Out-Null
      Say 'Stopping the running OmniBase...' 'Calisan OmniBase durduruluyor...'
      Start-Sleep -Seconds 2
    } catch {
      # not running
    }
    $runtimeNode = Join-Path $InstallDir 'runtime\node.exe'
    Get-Process node -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $runtimeNode } | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500

    # 3. Extract app files
    Say 'Installing app files...' 'Uygulama dosyalari kuruluyor...'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
    $appDir = Join-Path $InstallDir 'app'
    $staging = Join-Path $InstallDir 'app.new'
    if (Test-Path $staging) { Remove-Item -Recurse -Force $staging }
    [System.IO.Compression.ZipFile]::ExtractToDirectory($appZip, $staging)
    if (Test-Path $appDir) { Remove-Item -Recurse -Force $appDir }
    Move-Item $staging $appDir
    Copy-Item (Join-Path $appDir 'packaging-windows\OmniBase.vbs') (Join-Path $InstallDir 'OmniBase.vbs') -Force
    Copy-Item (Join-Path $appDir 'packaging-windows\uninstall.ps1') (Join-Path $InstallDir 'uninstall.ps1') -Force
    Copy-Item (Join-Path $appDir 'desktop\app.ico') (Join-Path $InstallDir 'OmniBase.ico') -Force

    # 4. Official Node.js runtime (SHA-256 verified)
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } else { 'x64' }
    $haveRuntime = $false
    if (Test-Path $runtimeNode) {
      try { $haveRuntime = ((& $runtimeNode --version) -eq $NodeVersion) } catch { $haveRuntime = $false }
    }
    if (-not $haveRuntime) {
      $zipName = "node-$NodeVersion-win-$arch.zip"
      $expected = $NodeSha256[$arch]
      $nodeZip = Join-Path $tmpDir $zipName
      Say "Downloading Node.js $NodeVersion ($arch, ~35 MB) from nodejs.org..." "Node.js $NodeVersion ($arch, ~35 MB) nodejs.org'dan indiriliyor..."
      Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/$NodeVersion/$zipName" -OutFile $nodeZip
      $actualNode = (Get-FileHash -Algorithm SHA256 $nodeZip).Hash.ToLowerInvariant()
      if ($actualNode -ne $expected.ToLowerInvariant()) {
        throw 'Node.js failed SHA-256 verification. / Node.js SHA-256 dogrulamasindan gecemedi.'
      }
      $runtimeDir = Join-Path $InstallDir 'runtime'
      New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null
      $z = [System.IO.Compression.ZipFile]::OpenRead($nodeZip)
      try {
        $entry = $z.Entries | Where-Object { $_.FullName -match '^[^/\\]+[/\\]node\.exe$' } | Select-Object -First 1
        if (-not $entry) { throw 'node.exe not found in Node.js package' }
        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $runtimeNode, $true)
      } finally {
        $z.Dispose()
      }
      Say 'Node.js verified (SHA-256).' 'Node.js dogrulandi (SHA-256).'
    }

    # 5. Start Menu, Desktop & Startup background server shortcuts pointing directly to Microsoft-signed node.exe (never blocked by Smart App Control!)
    $launcherJs = Join-Path $appDir 'desktop\launch-app.js'
    $icon = Join-Path $InstallDir 'OmniBase.ico'
    $shell = New-Object -ComObject WScript.Shell
    foreach ($dir in @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop'))) {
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
    if (-not $env:OMNIBASE_NO_AUTOSTART) {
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

    New-Item -ItemType Directory -Force -Path $DataHome | Out-Null

    # 6. Auto-register Chrome/Edge official External Extension when Chrome Web Store ID is published
    if ($ChromeExtId -and ($ChromeExtId -match '^[a-p]{32}$')) {
      $cwsUrl = 'https://clients2.google.com/service/update2/crx'
      foreach ($regBase in @('HKCU:\Software\Google\Chrome\Extensions', 'HKCU:\Software\Microsoft\Edge\Extensions')) {
        try {
          $extKey = Join-Path $regBase $ChromeExtId
          New-Item -Path $extKey -Force | Out-Null
          Set-ItemProperty -Path $extKey -Name 'update_url' -Value $cwsUrl
        } catch {
          # non-fatal
        }
      }
      Say 'Browser extension registered for Chrome/Edge.' 'Tarayici eklentisi Chrome/Edge icin otomatik kaydedildi.'
    }

    Write-Host ''
    Say "Installed! Notes stay in $DataHome" "Kuruldu! Notlarin su klasorde: $DataHome"

    if (-not $env:OMNIBASE_NO_LAUNCH) {
      Say 'Opening OmniBase...' 'OmniBase aciliyor...'
      $env:OMNIBASE_DATA_HOME = $DataHome
      & $runtimeNode --no-warnings $launcherJs
    }
  } finally {
    if (Test-Path $tmpDir) { Remove-Item -Recurse -Force $tmpDir -ErrorAction SilentlyContinue }
  }
}

Install-OmniBase
