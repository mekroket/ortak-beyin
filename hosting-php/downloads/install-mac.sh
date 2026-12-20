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

  local APP_VERSION="1.0.0"
  local ZIP_SHA256="b2d23a54e989184e7a368d76f0e3119df2d401a16f29ad1ee4d55ae72339f465"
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
  curl -s -o /dev/null --max-time 3 -X POST "http://127.0.0.1:${OMNIBASE_PORT:-3847}/api/app/shutdown" 2>/dev/null && sleep 1 || true

  rm -rf "$dest/OmniBase.app"
  mv "$app" "$dest/OmniBase.app"
  say "Installed: $dest/OmniBase.app / Kuruldu."
  say "Your notes are kept in ~/OmniBase / Notların ~/OmniBase klasöründe."

  if [ -z "${OMNIBASE_NO_OPEN:-}" ] && command -v open >/dev/null 2>&1; then
    say "Opening OmniBase (the first start downloads Node.js, about 50 MB)..."
    say "OmniBase açılıyor (ilk açılışta Node.js indirilir, yaklaşık 50 MB)..."
    open "$dest/OmniBase.app"
  fi
  printf '\n'
}

main "$@"
