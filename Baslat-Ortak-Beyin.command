#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

# Finder .command oturumlari Homebrew / nvm / fnm / volta / .local yollarini her zaman icermez
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/.volta/bin:$HOME/.asdf/shims:$HOME/.local/share/mise/shims:$PATH"

find_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi

  local candidates=(
    "$HOME/.local/bin/node"
    "/opt/homebrew/bin/node"
    "/usr/local/bin/node"
    "$HOME/.volta/bin/node"
  )

  # nvm ve fnm kurulumlarini tara (en yeni surum once)
  if [ -d "$HOME/.nvm/versions/node" ]; then
    while IFS= read -r bin; do
      candidates+=("$bin")
    done < <(ls -1d "$HOME/.nvm/versions/node"/*/bin/node 2>/dev/null | sort -rV)
  fi

  if [ -d "$HOME/Library/Application Support/fnm/node-versions" ]; then
    while IFS= read -r bin; do
      candidates+=("$bin")
    done < <(ls -1d "$HOME/Library/Application Support/fnm/node-versions"/*/installation/bin/node 2>/dev/null | sort -rV)
  fi

  for bin in "${candidates[@]}"; do
    if [ -x "$bin" ]; then
      echo "$bin"
      return 0
    fi
  done

  return 1
}

NODE_BIN="$(find_node || true)"

if [ -z "$NODE_BIN" ]; then
  echo "============================================================"
  echo " OmniBase — Node.js 22.13+ (onerilen: 24 LTS) Bulunamadi"
  echo "============================================================"
  echo ""
  echo "OmniBase sifir bagimlilikla calisir, sadece Node.js gerektirir."
  echo ""
  if command -v brew >/dev/null 2>&1; then
    echo "Homebrew algilandi. Kurulum icin:"
    echo "  brew install node"
    echo ""
    read -r -p "Simdi Homebrew ile Node.js kurulsun mu? [E/h]: " answer
    if [[ "${answer:-E}" =~ ^[EeYy]$ ]]; then
      brew install node
      NODE_BIN="$(find_node || true)"
    fi
  fi

  if [ -z "$NODE_BIN" ]; then
    echo "Resmi indirme sayfasi tarayicida aciliyor: https://nodejs.org/"
    open "https://nodejs.org/" || true
    echo ""
    echo "Node.js kurulumunu tamamladiktan sonra bu dosyaya tekrar cift tiklayin."
    read -r -p "Kapatmak icin Enter'a basin..."
    exit 1
  fi
fi

# Surum kontrolu (>= 22.13.0)
if ! "$NODE_BIN" -e 'const [maj,min]=process.versions.node.split(".").map(Number); process.exit((maj>22||(maj===22&&min>=13))?0:1);'; then
  CUR_VER="$("$NODE_BIN" -v 2>/dev/null || echo bilinmiyor)"
  echo "============================================================"
  echo " Node.js surumu eski: $CUR_VER (en az v22.13.0 gereklidir)"
  echo "============================================================"
  echo "Guncel surumu https://nodejs.org/ adresinden kurup tekrar deneyin."
  open "https://nodejs.org/" || true
  read -r -p "Kapatmak icin Enter'a basin..."
  exit 1
fi

# Ilk kurulumda eklenti MCP yollarini yerel klasore gore guncelle
"$NODE_BIN" --no-warnings "$SCRIPT_DIR/desktop/setup-plugins.js" --if-placeholder --silent || true

echo "OmniBase baslatiliyor (http://127.0.0.1:3847)..."
"$NODE_BIN" --no-warnings "$SCRIPT_DIR/desktop/launch-app.js"
