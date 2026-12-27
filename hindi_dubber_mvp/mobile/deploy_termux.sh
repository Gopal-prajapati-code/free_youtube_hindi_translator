#!/data/data/com.termux/files/usr/bin/bash
# One-command Termux deployment / update for Hindi Dubber (mobile backend).
#
# Fresh phone:
#   pkg install -y git && git clone --depth 1 https://github.com/Gopal-prajapati-code/free_youtube_hindi_translator.git ~/hindi_dubber_repo && bash ~/hindi_dubber_repo/hindi_dubber_mvp/mobile/deploy_termux.sh
#
# Update / restart later:
#   bash ~/hindi_dubber_repo/hindi_dubber_mvp/mobile/deploy_termux.sh
set -e

REPO_URL="https://github.com/Gopal-prajapati-code/free_youtube_hindi_translator.git"
CLONE_DIR="$HOME/hindi_dubber_repo"
LOG_FILE="$HOME/hindi-dubber.log"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
BACKEND_DIR="$SCRIPT_DIR/backend"

echo "[1/6] Checking Termux packages ..."
command -v git >/dev/null 2>&1 || (pkg update -y && pkg install -y git)
command -v python >/dev/null 2>&1 || pkg install -y python

if [ -d "$REPO_ROOT/.git" ]; then
  echo "[2/6] Updating repo (git pull) ..."
  git -C "$REPO_ROOT" pull --ff-only || echo "WARN: git pull failed; continuing with local files."
  pkill -f "python server.py" 2>/dev/null || true
elif [ ! -f "$BACKEND_DIR/server.py" ]; then
  echo "[2/6] Cloning repository ..."
  if [ -d "$CLONE_DIR/.git" ]; then
    git -C "$CLONE_DIR" pull --ff-only || true
  else
    git clone --depth 1 "$REPO_URL" "$CLONE_DIR"
  fi
  BACKEND_DIR="$CLONE_DIR/hindi_dubber_mvp/mobile/backend"
fi

if [ ! -f "$BACKEND_DIR/server.py" ]; then
  echo "ERROR: backend not found ($BACKEND_DIR)"
  exit 1
fi

echo "[3/6] Installing/updating Python packages (edge-tts, yt-dlp, fastapi) ..."
python -m pip install --upgrade pip
pip install -r "$BACKEND_DIR/requirements.txt"

echo "[4/6] Setting up Termux:Boot auto-start (optional) ..."
BOOT_DIR="$HOME/.termux/boot"
mkdir -p "$BOOT_DIR"
cat > "$BOOT_DIR/hindi-dubber.sh" <<EOF
#!/data/data/com.termux/files/usr/bin/sh
termux-wake-lock
cd "$BACKEND_DIR"
exec python server.py >> "$LOG_FILE" 2>&1
EOF
chmod +x "$BOOT_DIR/hindi-dubber.sh"
command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock || true

echo "[5/6] Starting backend on http://127.0.0.1:8765 ..."
pkill -f "python server.py" 2>/dev/null || true
cd "$BACKEND_DIR"
nohup python server.py > "$LOG_FILE" 2>&1 &
SERVER_PID=$!
sleep 3

echo "[6/6] Health check + yt-dlp caption test ..."
python - <<'PY'
import json
import sys
import urllib.request

try:
    with urllib.request.urlopen("http://127.0.0.1:8765/health", timeout=5) as res:
        data = json.loads(res.read().decode("utf-8"))
    print("Health:", data)
    if not data.get("ready"):
        sys.exit(1)
except Exception as exc:
    print("Health check failed:", exc)
    sys.exit(1)

try:
    import yt_dlp  # noqa: F401
    print("yt-dlp: installed", getattr(yt_dlp.version, "__version__", ""))
except Exception as exc:
    print("yt-dlp missing:", exc)
    sys.exit(1)
PY
STATUS=$?
if [ "$STATUS" -ne 0 ]; then
  echo "Backend setup failed. Log:"
  tail -n 25 "$LOG_FILE" || true
  exit 1
fi

echo ""
echo "DONE. Backend is running (PID $SERVER_PID)."
echo "- Logs: tail -f $LOG_FILE"
echo "- Stop: pkill -f 'python server.py'"
echo "- Restart/update: bash $BACKEND_DIR/../deploy_termux.sh"
echo "- Userscript (auto-updates via updateURL):"
echo "  https://raw.githubusercontent.com/Gopal-prajapati-code/free_youtube_hindi_translator/main/hindi_dubber_mvp/mobile/userscript/hindi-dubber.user.js"
