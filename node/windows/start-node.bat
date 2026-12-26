@echo off
rem Compute on Demand starter node (bootstrap + relay + read-only dashboard on http://127.0.0.1:8787).
rem Double-click to run. Extra options are passed to start-node.ps1, e.g.:  start-node.bat -Port 8788 -NoBrowser
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-node.ps1" %*
if errorlevel 1 pause
