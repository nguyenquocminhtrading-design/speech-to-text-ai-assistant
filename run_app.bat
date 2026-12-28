@echo off
setlocal
cd /d "%~dp0"
where python >nul 2>nul
if errorlevel 1 (
  echo Python 3.11 or newer is required. Install Python, then run this file again.
  pause
  exit /b 1
)
where pythonw.exe >nul 2>nul
if errorlevel 1 (
  python launcher.py
  if errorlevel 1 pause
) else (
  start "" pythonw.exe launcher.py
)
