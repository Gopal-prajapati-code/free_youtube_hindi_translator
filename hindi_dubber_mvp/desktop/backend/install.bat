@echo off
title Hindi Dubber Backend - Setup
cd /d "%~dp0"
py -3.11 -m venv .venv
if errorlevel 1 (
  echo Python 3.11 was not found. Install Python 3.11 x64 first.
  pause
  exit /b 1
)
call .venv\Scripts\activate
python -m pip install --upgrade pip
pip install -r requirements.txt
if errorlevel 1 (
  echo Package installation failed.
  pause
  exit /b 1
)
python setup_models.py
if errorlevel 1 (
  echo Model setup failed. Check internet and run setup_models.py again.
  pause
  exit /b 1
)
echo.
echo Setup finished. Start the backend with run.bat
pause
