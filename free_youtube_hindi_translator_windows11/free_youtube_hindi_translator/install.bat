@echo off
title Free YouTube Hindi Translator - Setup
py -3.11 -m venv .venv
if errorlevel 1 (
  echo Python 3.11 was not found. Install Python 3.11 x64 first.
  pause
  exit /b 1
)
call .venv\Scripts\activate
python -m pip install --upgrade pip
pip install -r requirements.txt
python -c "import argostranslate.package as p; p.update_package_index(); a=p.get_available_packages(); x=next((z for z in a if z.from_code=='en' and z.to_code=='hi'), None); print('English-Hindi package:', x); p.install_from_path(x.download()) if x else print('Package not found')"
echo.
echo Setup finished. Install VB-CABLE separately and reboot Windows if requested.
pause
