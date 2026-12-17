@echo off
chcp 65001 >nul
echo Ortak Beyin arka plan sunucusu Windows baslangicina ekleniyor...
powershell -NoProfile -Command "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut([Environment]::GetFolderPath('Startup') + '\Ortak Beyin Sunucu.lnk'); $s.TargetPath = $env:WINDIR + '\System32\wscript.exe'; $s.Arguments = '//B \"%~dp0desktop\start-server.vbs\"'; $s.WorkingDirectory = '%~dp0'; $s.IconLocation = '%~dp0desktop\app.ico,0'; $s.Save()"
echo Tamamlandi! Bilgisayar acildiginda Ortak Beyin arka planda hazir olacaktir.
pause
