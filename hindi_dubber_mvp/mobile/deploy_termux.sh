#!/data/data/com.termux/files/usr/bin/bash
# One-command Termux deployment for Hindi Dubber (mobile backend).
# Usage (fresh phone):
#   pkg install -y git && git clone --depth 1 https://github.com/Gopal-prajapati-code/free_youtube_hindi_translator.git ~/hindi_dubber_repo && bash ~/hindi_dubber_repo/hindi_dubber_mvp/mobile/deploy_termux.sh
set -e

REPO_URL="https://github.com/Gopal-prajapati-code/free_youtube_hindi_translator.git"
REPO_DIR="$HOME/hindi_dubber_repo"
LOG_FILE="$HOME/hindi-dubber.log"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BACKEND_DIR=""

if [ -f "$SCRIPT_DIR/backend/server.py" ] && [ -f "$SCRIPT_DIR/backend/requirements.txt" ]; then
  BACKEND_DIR="$SCRIPT_DIR/backend"
else
  echo "[1/5] Installing git + python ..."
  pkg update -y
  pkg install -y git python
  if [ -d "$REPO_DIR/.git" ]; then
    echo "[2/5] Updating existing repo ..."
    git -C "$REPO_DIR" pull --ff-only || true
  else
    echo "[2/5] Cloning repository ..."
    git clone --depth 1 "$REPO_URL" "$REPO_DIR"
  fi
  BACKEND_DIR="$REPO_DIR/hindi_dubber_mvp/mobile/backend"
fi

if [ ! -d "$BACKEND_DIR" ]; then
  echo "ERROR: backend folder not found ($BACKEND_DIR)"
  exit 1
fi

echo "[3/5] Installing Python packages ..."
command -v python >/dev/null 2>&1 || pkg install -y python
python -m pip install --upgrade pip
pip install -r "$BACKEND_DIR/requirements.txt"

echo "[4/5] Setting up Termux:Boot auto-start (optional) ..."
BOOT_DIR="$HOME/.termux/boot"
mkdir -p "$BOOT_DIR"
cat > "$BOOT_DIR/hindi-dubber.sh" <<EOF
#!/data/data/com.termux/files/usr/bin/sh
termux-wake-lock
cd "$BACKEND_DIR"
exec python server.py >> "$LOG_FILE" 2>&1
EOF
chmod +x "$BOOT_DIR/hindi-dubber.sh"

echo "[5/5] Starting backend on http://127.0.0.1:8765 ..."
pkill -f "python server.py" 2>/dev/null || true
cd "$BACKEND_DIR"
nohup python server.py > "$LOG_FILE" 2>&1 &
SERVER_PID=$!
sleep 3

python - <<'PY'
import json
import sys
import urllib.request

try:
    with urllib.request.urlopen("http://127.0.0.1:8765/health", timeout=5) as res:
        data = json.loads(res.read().decode("utf-8"))
    print("Health:", data)
    sys.exit(0 if data.get("ready") else 1)
except Exception as exc:
    print("Health check failed:", exc)
    sys.exit(1)
PY
STATUS=$?
if [ "$STATUS" -ne 0 ]; then
  echo "Backend did not start. Log:"
  tail -n 20 "$LOG_FILE" || true
  exit 1
fi

echo ""
echo "DONE. Backend is running (PID $SERVER_PID)."
echo "- Logs: tail -f $LOG_FILE"
echo "- Stop: pkill -f 'python server.py'"
echo "- Restart: bash $BACKEND_DIR/run.sh"
echo "- Next: install Tampermonkey in Edge Android and add:"
echo "  https://raw.githubusercontent.com/Gopal-prajapati-code/free_youtube_hindi_translator/main/hindi_dubber_mvp/mobile/userscript/hindi-dubber.user.js"
