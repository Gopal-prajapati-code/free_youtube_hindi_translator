#!/data/data/com.termux/files/usr/bin/bash
set -e
cd "$(dirname "$0")"
pkg update -y
pkg install -y python
python -m pip install --upgrade pip
pip install -r requirements.txt
echo ""
echo "Install finished. Start the backend with: bash run.sh"
