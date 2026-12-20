#!/bin/bash
# OmniBase.app launcher (Contents/MacOS/OmniBase).
# On first launch it downloads the official Node.js runtime from nodejs.org into
# ~/Library/Application Support/OmniBase and checks its SHA-256 against the value
# pinned at build time. Notes live in ~/OmniBase.
set -uo pipefail

NODE_VERSION="__NODE_VERSION__"
SHA_ARM64="__SHA_DARWIN_ARM64__"
SHA_X64="__SHA_DARWIN_X64__"

RESOURCES="$(cd "$(dirname "$0")/../Resources" && pwd)"
APP_DIR="$RESOURCES/app"
SUPPORT_DIR="$HOME/Library/Application Support/OmniBase"
export OMNIBASE_DATA_HOME="$HOME/OmniBase"
# Finder/Launchpad start the app without a console: keep a log for when something goes wrong
export OMNIBASE_LOG_DIR="$HOME/Library/Logs/OmniBase"
mkdir -p "$OMNIBASE_LOG_DIR"
if [ ! -t 1 ]; then
  exec >>"$OMNIBASE_LOG_DIR/launcher.log" 2>&1
fi
echo "--- $(date '+%Y-%m-%d %H:%M:%S') OmniBase launcher ($(uname -m), macOS $(/usr/bin/sw_vers -productVersion 2>/dev/null))"

alert() {
  /usr/bin/osascript -e "display dialog \"$1\" with title \"OmniBase\" buttons {\"OK\"} default button \"OK\" with icon caution" >/dev/null 2>&1 || true
}

case "$(uname -m)" in
  arm64) ARCH="arm64"; EXPECTED="$SHA_ARM64" ;;
  x86_64) ARCH="x64"; EXPECTED="$SHA_X64" ;;
  *) alert "This Mac is not supported (unknown processor: $(uname -m))."; exit 1 ;;
esac

# Stable path: MCP configs written for Claude/Antigravity keep pointing here across updates.
NODE_BIN="$SUPPORT_DIR/runtime/bin/node"

if [ ! -x "$NODE_BIN" ] || [ "$("$NODE_BIN" --version 2>/dev/null)" != "$NODE_VERSION" ]; then
  /usr/bin/osascript -e 'display notification "Preparing OmniBase for first use (downloading Node.js, about 50 MB)..." with title "OmniBase"' >/dev/null 2>&1 || true
  TMP="$(mktemp -d)"
  TARBALL="$TMP/node.tar.gz"
  if ! /usr/bin/curl -fsSL --retry 3 -o "$TARBALL" "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-darwin-$ARCH.tar.gz"; then
    rm -rf "$TMP"
    alert "Could not download Node.js. Check your internet connection and open OmniBase again.\n\nNode.js indirilemedi. Internet baglantini kontrol edip OmniBase'i yeniden ac."
    exit 1
  fi
  ACTUAL="$(/usr/bin/shasum -a 256 "$TARBALL" | /usr/bin/awk '{print $1}')"
  if [ "$ACTUAL" != "$EXPECTED" ]; then
    rm -rf "$TMP"
    alert "The downloaded Node.js file failed its security check (SHA-256 mismatch). Nothing was installed.\n\nIndirilen Node.js dosyasi guvenlik kontrolunden gecemedi."
    exit 1
  fi
  /usr/bin/tar -xzf "$TARBALL" -C "$TMP" "node-$NODE_VERSION-darwin-$ARCH/bin/node"
  mkdir -p "$SUPPORT_DIR/runtime/bin"
  mv -f "$TMP/node-$NODE_VERSION-darwin-$ARCH/bin/node" "$NODE_BIN"
  chmod 755 "$NODE_BIN"
  rm -rf "$TMP"
fi

if [ ! -x "$NODE_BIN" ]; then
  alert "OmniBase could not prepare its Node.js runtime. Please download OmniBase again."
  exit 1
fi

mkdir -p "$OMNIBASE_DATA_HOME"
cd "$APP_DIR" || exit 1
echo "node $("$NODE_BIN" --version 2>&1) -> launch-app.js"
"$NODE_BIN" --no-warnings "$APP_DIR/desktop/launch-app.js"
status=$?
# launch-app.js shows its own dialog for a server that will not start; this catches anything else
if [ "$status" -ne 0 ] && [ "$status" -ne 1 ]; then
  alert "OmniBase could not start (code $status). Details: ~/Library/Logs/OmniBase\n\nOmniBase baslatilamadi. Ayrintilar: ~/Library/Logs/OmniBase"
fi
exit "$status"
