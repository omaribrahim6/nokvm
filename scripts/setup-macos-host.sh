#!/usr/bin/env bash
set -euo pipefail

export PATH="/usr/bin:/bin:/usr/sbin:/sbin"
unset BASH_ENV ENV CDPATH

# One-time owner bootstrap script for a target macOS machine.
# Run physically (or in an authorized local terminal) on the Mac you want to manage with t3nokvm.

if [ "$(uname -s)" != "Darwin" ]; then
  echo "Error: setup-macos-host.sh runs on the target Mac. On the controller, run: t3nokvm init --target mac --host <mac-ip> --user <mac-user>" >&2
  exit 1
fi

echo "==> t3nokvm macOS Host Setup"
echo "    macOS $(sw_vers -productVersion) ($(uname -m))"

# 1. Prevent Screen Sharing disconnect from re-locking the screen / detaching Keychain
echo "==> Disabling com.apple.RemoteManagement RestoreMachineState..."
sudo defaults write /Library/Preferences/com.apple.RemoteManagement RestoreMachineState -bool NO

# 2. Prevent login.keychain-db from auto-locking on idle/sleep
echo "==> Hardening login.keychain-db against idle/sleep auto-lock..."
security set-keychain-settings "$HOME/Library/Keychains/login.keychain-db"

# 3. Verify Remote Login (SSH) and Screen Sharing (RFB TCP 5900)
echo "==> Checking Remote Login (SSH) and Screen Sharing (RFB 5900)..."
if sudo systemsetup -getremotelogin 2>/dev/null | grep -qi "On"; then
  echo "    [OK] Remote Login (SSH) is ON"
else
  echo "    [ACTION NEEDED] Enable System Settings > General > Sharing > Remote Login"
fi

if nc -z 127.0.0.1 5900 >/dev/null 2>&1; then
  echo "    [OK] Screen Sharing / RFB (port 5900) is listening"
else
  echo "    [ACTION NEEDED] Enable System Settings > General > Sharing > Screen Sharing"
fi

# 4. Build native Swift helper (ScreenCaptureKit, AX prompt inspector, CGVirtualDisplay, CGEvent)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
HELPER_DIR="$REPO_ROOT/native/macos-helper"

if xcode-select -p >/dev/null 2>&1 && command -v swift >/dev/null 2>&1 && [ -d "$HELPER_DIR" ]; then
  echo "==> Building t3nokvm-macos Swift helper..."
  (cd "$HELPER_DIR" && swift build -c release)
  HELPER_SRC="$HELPER_DIR/.build/release/t3nokvm-macos"
  if [ -L "$HELPER_SRC" ] || [ ! -f "$HELPER_SRC" ]; then
    echo "Error: built helper is missing or not a regular non-symlink file: $HELPER_SRC" >&2
    exit 1
  fi
  sudo install -m 0755 -o root -g wheel "$HELPER_SRC" /usr/local/bin/t3nokvm-macos
  echo "    [OK] Installed /usr/local/bin/t3nokvm-macos"
else
  echo "    [ACTION NEEDED] Install Xcode Command Line Tools: xcode-select --install"
  echo "                    Then re-run this script. Without them there is no t3nokvm-macos helper and no python3,"
  echo "                    so protected-prompt detection fails closed (every input needs a protected-prompt lease),"
  echo "                    and the pboard probe and clipboard tools stop working."
fi

# 5. Check Apple Silicon macOS 26+ pre-boot FileVault SSH unlock capability
if [ "$(uname -m)" = "arm64" ] && man -w apple_ssh_and_filevault >/dev/null 2>&1; then
  echo "    [OK] Native macOS 26+ Apple Silicon pre-boot SSH FileVault unlock is supported on this host!"
else
  echo "    [INFO] Native pre-boot SSH FileVault unlock not detected; planned reboots use 'fdesetup authrestart'."
fi

echo ""
echo "==> Done! Next steps (on the controller machine that runs your agent):"
echo "    1. Run: t3nokvm init --target mac --host <this-mac-ip> --user $(whoami)"
echo "       (use --host 127.0.0.1 only if the agent runs on this Mac)"
echo "    2. Run: t3nokvm doctor --target mac"
echo "    3. Run: t3nokvm verify --target mac --out ./verify-reports/macbook"
