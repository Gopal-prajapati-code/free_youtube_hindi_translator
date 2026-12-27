@echo off
title Hindi Dubber Backend
chcp 65001 >nul
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
  echo Backend is not installed. Run install.bat first.
  pause
  exit /b 1
)
".venv\Scripts\python.exe" server.py
pause
