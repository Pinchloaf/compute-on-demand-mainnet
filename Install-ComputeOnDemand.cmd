@echo off
rem Compute on Demand - double-click to install (per user, no admin rights needed).
setlocal
title Compute on Demand installer
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0installer\windows\install.ps1" %*
if errorlevel 1 (
  echo.
  echo The installer stopped. Read the message above, then press a key to close this window.
  pause >nul
)
