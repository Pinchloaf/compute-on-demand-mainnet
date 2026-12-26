@echo off
rem Compute on Demand - uninstall. Runs a copy from %TEMP% so the app folder can be removed (one line: this file is deleted while it runs).
copy /y "%~dp0installer\windows\uninstall.ps1" "%TEMP%\cod-uninstall.ps1" >nul & copy /y "%~dp0installer\windows\autostart.ps1" "%TEMP%\cod-autostart.ps1" >nul & cd /d "%TEMP%" & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%TEMP%\cod-uninstall.ps1" -AppDir "%~dp0." %* & pause & exit /b
