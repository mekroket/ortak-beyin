#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LABEL="tr.com.omnibase.server"
LAUNCH_AGENTS_DIR="$HOME/Library/LaunchAgents"
PLIST_PATH="$LAUNCH_AGENTS_DIR/$LABEL.plist"
LOG_DIR="$SCRIPT_DIR/data"
UID_NUM="$(id -u)"

export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/.volta/bin:$HOME/.asdf/shims:$HOME/.local/share/mise/shims:$PATH"

find_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  for bin in "$HOME/.local/bin/node" "/opt/homebrew/bin/node" "/usr/local/bin/node" "$HOME/.volta/bin/node"; do
    if [ -x "$bin" ]; then
      echo "$bin"
      return 0
    fi
  done
  if [ -d "$HOME/.nvm/versions/node" ]; then
    local nvm_node
    nvm_node="$(ls -1d "$HOME/.nvm/versions/node"/*/bin/node 2>/dev/null | sort -rV | head -n 1 || true)"
    if [ -n "$nvm_node" ] && [ -x "$nvm_node" ]; then
      echo "$nvm_node"
      return 0
    fi
  fi
  return 1
}

uninstall_agent() {
  launchctl bootout "gui/$UID_NUM" "$PLIST_PATH" 2>/dev/null || launchctl unload "$PLIST_PATH" 2>/dev/null || true
  rm -f "$PLIST_PATH"
  echo "OmniBase macOS otomatik baslatma kaldirildi."
}

if [ -f "$PLIST_PATH" ]; then
  echo "OmniBase otomatik baslatma servisi zaten kurulu ($PLIST_PATH)."
  echo "  [1] Yeniden kur / guncelle"
  echo "  [2] Otomatik baslatmayi kaldir"
  read -r -p "Seciminiz [1/2]: " choice
  if [ "${choice:-1}" = "2" ]; then
    uninstall_agent
    read -r -p "Kapatmak icin Enter'a basin..."
    exit 0
  fi
fi

NODE_BIN="$(find_node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "Hata: Node.js 22.13+ bulunamadi. Once https://nodejs.org/ uzerinden Node.js kurun."
  read -r -p "Kapatmak icin Enter'a basin..."
  exit 1
fi

if ! "$NODE_BIN" -e 'const [maj,min]=process.versions.node.split(".").map(Number); process.exit((maj>22||(maj===22&&min>=13))?0:1);'; then
  echo "Hata: Node.js 22.13.0 veya uzeri gereklidir (mevcut: $("$NODE_BIN" -v))."
  read -r -p "Kapatmak icin Enter'a basin..."
  exit 1
fi

mkdir -p "$LAUNCH_AGENTS_DIR" "$LOG_DIR"

cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>--no-warnings</string>
    <string>$SCRIPT_DIR/desktop/run-server.js</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$SCRIPT_DIR</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$(dirname "$NODE_BIN"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>StandardOutPath</key>
  <string>$LOG_DIR/server.log</string>
  <key>StandardErrorPath</key>
  <string>$LOG_DIR/server.err.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$UID_NUM" "$PLIST_PATH" 2>/dev/null || launchctl unload "$PLIST_PATH" 2>/dev/null || true
if ! launchctl bootstrap "gui/$UID_NUM" "$PLIST_PATH" 2>/dev/null; then
  launchctl load -w "$PLIST_PATH"
fi

echo ""
echo "Tamamlandi! Mac acildiginda OmniBase arka planda otomatik olarak baslatilacaktir."
echo "Adres: http://127.0.0.1:3847"
echo "Servis dosyasi: $PLIST_PATH"
read -r -p "Kapatmak icin Enter'a basin..."
