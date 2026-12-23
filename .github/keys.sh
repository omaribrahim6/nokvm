#!/usr/bin/env bash
# Throwaway: do typed keys arrive on this macOS version, and if not, what refuses them?
set -uo pipefail
mkdir -p probe-out; O="$PWD/probe-out"; A=/Users/Shared
say() { echo; echo "=== $* ($(date +%T))"; }
nokvm() { node dist/cli.js "$@" --target ci; }
shot() { nokvm screenshot --out "$O/$1.png" 2>&1 | tail -1; }
swiftc -o /tmp/login .github/login.swift &
T="$(date '+%Y-%m-%d %H:%M:%S')"
bash scripts/setup-ci-desktop.sh; wait
mac() { ssh -o BatchMode=yes "t3test@$(ipconfig getifaddr en0)" "$@" < /dev/null; }
mkdir -p $A/RealApp.app/Contents/MacOS
cat > $A/RealApp.app/Contents/Info.plist <<P
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.example.RealApp</string><key>CFBundleName</key><string>RealApp</string><key>CFBundleExecutable</key><string>RealApp</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>
P
cp /tmp/login $A/RealApp.app/Contents/MacOS/RealApp; codesign -s - --force $A/RealApp.app 2>/dev/null
start() { mac "pkill -x RealApp; sleep 1; rm -f /tmp/RealApp.out; open $*; sleep 3"; }
inside() { # runs a command from the desktop session instead of from ssh
  mac "cat > /tmp/j.plist; launchctl bootout gui/\$(id -u)/dev.example.j 2>/dev/null; launchctl bootstrap gui/\$(id -u) /tmp/j.plist"; }
mac() { ssh -o BatchMode=yes "t3test@$(ipconfig getifaddr en0)" "$@"; }
job() { local args=""; for x in "$@"; do args="$args<string>$x</string>"; done
  printf '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>dev.example.j</string><key>RunAtLoad</key><true/><key>ProgramArguments</key><array>%s</array></dict></plist>' "$args" | inside; sleep 4; }
quit() { mac 'pkill -x RealApp; rm -f /tmp/RealApp.out; sleep 1' < /dev/null; }
result() { nokvm type --text hello --enter 2>&1 | grep -i 'details\|error'; sleep 1; echo "app received: $(mac 'cat /tmp/RealApp.out 2>/dev/null' < /dev/null)"; shot "$1"; }
say "spotlight, before any app was opened over ssh"; nokvm key --shortcut cmd+space > /dev/null; sleep 2; nokvm type --text hello > /dev/null; sleep 1; shot spotlight; nokvm key --shortcut escape >/dev/null; nokvm key --shortcut escape >/dev/null
say "opened from inside the desktop"; quit; job /usr/bin/open $A/RealApp.app; result inside
say "opened over ssh"; quit; mac "open $A/RealApp.app; sleep 3" < /dev/null; result ssh
say "opened over ssh through launchctl asuser"; quit; mac "launchctl asuser \$(id -u) open $A/RealApp.app; sleep 3" < /dev/null; result asuser
say "opened from inside again"; quit; job /usr/bin/open $A/RealApp.app; result inside2
say "app login, opened from inside"; quit; job /usr/bin/open $A/RealApp.app
SECRET="Pa55-$(openssl rand -hex 4)"; (umask 077; printf '%s\n' "$SECRET" > "$HOME/.config/t3nokvm/ci.real.secret")
script -q /dev/null node dist/cli.js app-login add --name real --app "$A/RealApp.app" --password-file "$HOME/.config/t3nokvm/ci.real.secret" --target ci | head -1
nokvm app-login fill --name real 2>&1 | grep -i 'details\|refus'; sleep 1; mac 'cat /tmp/RealApp.out' < /dev/null | sed "s/$SECRET/<the saved password>/"
exit 0
