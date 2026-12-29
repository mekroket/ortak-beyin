#!/bin/bash
# OmniBase macOS installer
#
#   curl -fsSL https://omnibase.com.tr/install-mac.sh | bash
#
# Downloads OmniBase-macOS.zip, checks its SHA-256 (pinned when this script
# was built), installs OmniBase.app into /Applications (or ~/Applications)
# and opens it. Notes stay in ~/OmniBase and are never touched.
# Everything runs inside main(), so a partly downloaded script does nothing.

main() {
  set -euo pipefail

  local APP_VERSION="1.1.13"
  local ZIP_SHA256="9f2ba407a6758cdac18ca11ef240956446fd1ca14bc58fbc7e8943e93faae8fb"
  local CHROME_EXT_ID=""
  local NODE_VERSION="v24.24.0"
  local SHA_ARM64="a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14"
  local SHA_X64="584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272"
  local NODE_BASE="${OMNIBASE_NODE_BASE_URL:-https://nodejs.org/dist}"
  local PORT="${OMNIBASE_PORT:-3847}"
  local ZIP_URL="${OMNIBASE_ZIP_URL:-https://omnibase.com.tr/downloads/OmniBase-macOS.zip}"

  say() { printf '  %s\n' "$1"; }
  fail() {
    printf '\n  %s\n  %s\n\n' "$1" "$2" >&2
    exit 1
  }

  printf '\n  OmniBase %s — macOS\n  ------------------------------------------------------------\n' "$APP_VERSION"

  if [ "$(uname -s)" != "Darwin" ] && [ -z "${OMNIBASE_ALLOW_NON_MAC:-}" ]; then
    fail "This installer is for macOS." "Bu kurulum macOS içindir."
  fi

  local dest="${OMNIBASE_INSTALL_DIR:-}"
  if [ -z "$dest" ]; then
    if [ -w /Applications ]; then
      dest="/Applications"
    else
      dest="$HOME/Applications"
    fi
  fi
  mkdir -p "$dest"

  # Global (not local): the EXIT trap runs after main() has returned
  tmp="$(mktemp -d)"
  trap 'rm -rf "${tmp:-}"' EXIT

  say "Downloading OmniBase... / OmniBase indiriliyor..."
  curl -fSL --retry 3 --progress-bar -o "$tmp/OmniBase-macOS.zip" "$ZIP_URL" \
    || fail "Download failed. Check your internet connection and try again." "İndirme başarısız. İnternet bağlantını kontrol edip tekrar dene."

  local actual
  if command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$tmp/OmniBase-macOS.zip" | awk '{print $1}')"
  else
    actual="$(sha256sum "$tmp/OmniBase-macOS.zip" | awk '{print $1}')"
  fi
  if [ "$actual" != "$ZIP_SHA256" ]; then
    fail "The download failed its security check (SHA-256 mismatch). Nothing was installed." "İndirilen dosya güvenlik kontrolünden geçemedi (SHA-256 uyuşmuyor). Kurulum yapılmadı."
  fi
  say "Verified (SHA-256). / Doğrulandı (SHA-256)."

  mkdir -p "$tmp/x"
  if command -v ditto >/dev/null 2>&1; then
    ditto -x -k "$tmp/OmniBase-macOS.zip" "$tmp/x"
  else
    unzip -q "$tmp/OmniBase-macOS.zip" -d "$tmp/x"
  fi
  local app="$tmp/x/OmniBase.app"
  [ -f "$app/Contents/MacOS/OmniBase" ] || fail "The package is incomplete." "Paket eksik."
  chmod 755 "$app/Contents/MacOS/OmniBase"

  # An update must not leave the old server running
  curl -s -o /dev/null --max-time 3 -X POST "http://127.0.0.1:$PORT/api/app/shutdown" 2>/dev/null && sleep 1 || true

  rm -rf "$dest/OmniBase.app"
  mv "$app" "$dest/OmniBase.app"
  say "Installed: $dest/OmniBase.app / Kuruldu."
  say "Your notes are kept in ~/OmniBase / Notların ~/OmniBase klasöründe."

  # Pin to the Dock. The app's own process ends once the window is open
  # (the window belongs to Chrome or the browser), so macOS never offers
  # "Keep in Dock" for OmniBase itself; add the tile here instead.
  if [ -z "${OMNIBASE_NO_DOCK:-}" ] && command -v defaults >/dev/null 2>&1; then
    local app_url
    app_url="file://$(printf '%s' "$dest/OmniBase.app/" | sed 's/ /%20/g')"
    if defaults read com.apple.dock persistent-apps 2>/dev/null | grep -q "OmniBase.app"; then
      say "Already in the Dock. / Zaten Dock'ta."
    elif defaults write com.apple.dock persistent-apps -array-add "<dict><key>tile-data</key><dict><key>file-data</key><dict><key>_CFURLString</key><string>$app_url</string><key>_CFURLStringType</key><integer>15</integer></dict></dict></dict>" 2>/dev/null; then
      killall Dock >/dev/null 2>&1 || true
      say "Added to the Dock. / Dock'a eklendi."
    fi
  fi

  # The app needs the official Node.js runtime. Fetch it here, where the
  # progress is visible, instead of silently on the app's first start.
  local support="$HOME/Library/Application Support/OmniBase/runtime"
  local node_bin="$support/bin/node"
  if [ -z "${OMNIBASE_SKIP_RUNTIME:-}" ] && { [ ! -x "$node_bin" ] || [ "$("$node_bin" --version 2>/dev/null)" != "$NODE_VERSION" ]; }; then
    local arch expected
    case "$(uname -m)" in
      arm64) arch="arm64"; expected="$SHA_ARM64" ;;
      *) arch="x64"; expected="$SHA_X64" ;;
    esac
    say "Downloading Node.js $NODE_VERSION (about 50 MB)... / Node.js indiriliyor..."
    if curl -fSL --retry 3 --progress-bar -o "$tmp/node.tar.gz" "$NODE_BASE/$NODE_VERSION/node-$NODE_VERSION-darwin-$arch.tar.gz"; then
      local node_sha
      if command -v shasum >/dev/null 2>&1; then
        node_sha="$(shasum -a 256 "$tmp/node.tar.gz" | awk '{print $1}')"
      else
        node_sha="$(sha256sum "$tmp/node.tar.gz" | awk '{print $1}')"
      fi
      if [ "$node_sha" = "$expected" ]; then
        tar -xzf "$tmp/node.tar.gz" -C "$tmp" "node-$NODE_VERSION-darwin-$arch/bin/node"
        mkdir -p "$support/bin"
        mv -f "$tmp/node-$NODE_VERSION-darwin-$arch/bin/node" "$node_bin"
        chmod 755 "$node_bin"
        say "Node.js ready. / Node.js hazır."
      else
        say "Node.js failed its security check; the app will try again when it opens."
        say "Node.js güvenlik kontrolünden geçemedi; uygulama açılırken tekrar deneyecek."
      fi
    else
      say "Node.js could not be downloaded now; the app will try again when it opens."
      say "Node.js şu an indirilemedi; uygulama açılırken tekrar deneyecek."
    fi
  fi

  # Auto-register official Chrome External Extension JSON when Chrome Web Store ID is published
  if [ -n "$CHROME_EXT_ID" ] && printf '%s' "$CHROME_EXT_ID" | grep -Eq '^[a-p]{32}$'; then
    local ext_dir="$HOME/Library/Application Support/Google/Chrome/External Extensions"
    mkdir -p "$ext_dir"
    printf '{"external_update_url":"https://clients2.google.com/service/update2/crx"}\n' > "$ext_dir/$CHROME_EXT_ID.json"
    say "Browser extension registered for Chrome. / Tarayıcı eklentisi Chrome için otomatik kaydedildi."
  fi

  if [ -n "${OMNIBASE_NO_OPEN:-}" ] || ! command -v open >/dev/null 2>&1; then
    printf '\n'
    return 0
  fi

  say "Opening OmniBase... / OmniBase açılıyor..."
  open "$dest/OmniBase.app" || fail "macOS could not open OmniBase." "macOS OmniBase'i açamadı."

  # Wait for the local server so the user learns here whether it worked
  local i wait_s="${OMNIBASE_WAIT_SECONDS:-90}"
  for i in $(seq 1 "$wait_s"); do
    if curl -fs -o /dev/null --max-time 2 "http://127.0.0.1:$PORT/api/health" 2>/dev/null; then
      printf '\n'
      say "OmniBase is running. Its window opens in Chrome (or your default browser)."
      say "OmniBase çalışıyor. Penceresi Chrome'da (ya da varsayılan tarayıcında) açılır."
      say "Later, open it from Launchpad, Spotlight or Applications (Mac apps add no desktop icon)."
      say "Sonra Launchpad, Spotlight ya da Uygulamalar klasöründen aç (Mac uygulamaları masaüstüne simge koymaz)."
      printf '\n'
      return 0
    fi
    sleep 1
  done

  printf '\n'
  say "OmniBase did not start within $wait_s seconds. / OmniBase $wait_s saniyede başlamadı."
  say "Logs / Günlükler: ~/Library/Logs/OmniBase"
  local f
  for f in "$HOME/Library/Logs/OmniBase/launcher.log" "$HOME/Library/Logs/OmniBase/server.log"; do
    if [ -f "$f" ]; then
      printf '\n  == %s ==\n' "$f"
      tail -n 15 "$f" | sed 's/^/  /'
    fi
  done
  printf '\n'
  exit 1
}

main "$@"
