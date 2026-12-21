#!/usr/bin/env bash
set -euo pipefail

export PATH="/usr/bin:/bin:/usr/sbin:/sbin"
unset BASH_ENV ENV CDPATH

# Installs a reversible per-user Aqua LaunchAgent (com.t3nokvm.watchdog) that
# monitors pboard every 2s (restarting it automatically if hung) and optionally
# maintains a persistent 4K HiDPI virtual display.

if [ "$(uname -s)" != "Darwin" ]; then
  echo "Error: install-watchdog.sh runs on the target Mac, not on the controller." >&2
  exit 1
fi

if [ "$EUID" -eq 0 ]; then
  echo "Error: install-watchdog.sh must run as the desktop user, not root." >&2
  exit 1
fi

HELPER_INPUT="${1:-/usr/local/bin/t3nokvm-macos}"
WITH_VD="${WITH_VIRTUAL_DISPLAY:-false}"
WITH_WIFI_HEAL="${WITH_WIFI_HEAL:-false}"
UID_NUM="$(id -u)"
PLIST="$HOME/Library/LaunchAgents/com.t3nokvm.watchdog.plist"
PYTHON="/usr/bin/python3"

if ! xcode-select -p >/dev/null 2>&1 || [ ! -x "$PYTHON" ]; then
  echo "Error: Xcode Command Line Tools are required (they provide $PYTHON and the t3nokvm-macos helper)." >&2
  echo "       Install them with: xcode-select --install" >&2
  exit 1
fi
if [ ! -x "$HELPER_INPUT" ]; then
  echo "Error: helper $HELPER_INPUT is not installed. Run scripts/setup-macos-host.sh first." >&2
  exit 1
fi

HELPER="$("$PYTHON" - "$HELPER_INPUT" <<'PY'
import os
import stat
import sys

path = os.path.realpath(sys.argv[1])
if not os.path.isfile(path) or not os.access(path, os.X_OK):
    sys.stderr.write("Error: helper is not a regular executable file\n")
    sys.exit(1)
st = os.stat(path)
if st.st_uid not in (0, os.geteuid()):
    sys.stderr.write("Error: helper must be owned by root or the current user\n")
    sys.exit(1)
if st.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
    sys.stderr.write("Error: helper must not be group or world writable\n")
    sys.exit(1)
print(path)
PY
)"

umask 077
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs/t3nokvm"

TMP_PLIST="$(mktemp "$HOME/Library/LaunchAgents/.com.t3nokvm.watchdog.XXXXXX")"
cleanup_tmp() {
  rm -f "$TMP_PLIST"
}
trap cleanup_tmp EXIT

"$PYTHON" - "$TMP_PLIST" "$HELPER" "$HOME" "$WITH_VD" "$WITH_WIFI_HEAL" <<'PY'
import plistlib
import sys

out_path, helper, home, with_vd, with_wifi = sys.argv[1:6]
args = [helper, "watchdog", "--interval", "2"]
if with_vd == "true":
    args += ["--virtual-display", "--width", "1920", "--height", "1080", "--hidpi"]
if with_wifi == "true":
    args += ["--wifi-heal", "--wifi-fail-threshold", "15"]

plist = {
    "Label": "com.t3nokvm.watchdog",
    "ProgramArguments": args,
    "RunAtLoad": True,
    "KeepAlive": True,
    "ThrottleInterval": 5,
    "StandardOutPath": home + "/Library/Logs/t3nokvm/watchdog.log",
    "StandardErrorPath": home + "/Library/Logs/t3nokvm/watchdog.err.log",
}
with open(out_path, "wb") as fh:
    plistlib.dump(plist, fh)
PY

chmod 0600 "$TMP_PLIST"
mv -f "$TMP_PLIST" "$PLIST"
trap - EXIT

launchctl bootout "gui/${UID_NUM}" "$PLIST" 2>/dev/null || true
launchctl bootstrap "gui/${UID_NUM}" "$PLIST"
echo "Installed and started com.t3nokvm.watchdog in gui/${UID_NUM}"
echo "Logs: ${HOME}/Library/Logs/t3nokvm/watchdog.log"
