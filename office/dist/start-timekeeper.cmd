@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0mumu-autostart.ps1" -Mode Start -Interactive -Open
if errorlevel 1 pause
