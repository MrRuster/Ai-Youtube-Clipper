@echo off
setlocal
cd /d "%~dp0"
set "CLIPPER_RELEASE=%CD%\src-tauri\target\release\ClipDive.exe"
if not exist "%CLIPPER_RELEASE%" goto missing
powershell.exe -NoProfile -Command "$ErrorActionPreference='Stop'; $preview=Join-Path $PWD 'src-tauri\target\identity\preview'; $manifest=Join-Path $preview 'AppxManifest.xml'; $p=Get-AppxPackage -Name MrRust.ClipDive; if (Test-Path $manifest) { $version=([xml](Get-Content $manifest -Raw)).Package.Identity.Version; if (!$p -or $p.Version -ne $version -or $p.InstallLocation -ne $preview) { Add-AppxPackage -Register -Path $manifest -ExternalLocation (Split-Path $env:CLIPPER_RELEASE); $p=Get-AppxPackage -Name MrRust.ClipDive } }; if (!$p -or [string]$p.Status -ne 'Ok' -or $p.InstallLocation -notin @($preview,(Join-Path $PWD 'src-tauri\target\identity\payload'))) { exit 1 }"
if errorlevel 1 goto missing
start "" "%CLIPPER_RELEASE%"
exit /b 0

:missing
echo Local package unavailable. Build and register the preview first.
echo Use launch.bat for unpackaged development.
pause
exit /b 1
