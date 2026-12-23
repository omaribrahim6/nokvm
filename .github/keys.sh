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
tcc() { /usr/bin/log show --start "$T" --style compact --info --predicate 'process == "tccd" AND eventMessage CONTAINS "screensharing"' | grep -o 'AUTHREQ_CTX.*\|AUTHREQ_RESULT.*\|service=kTCC[A-Za-z]*.*' | cut -c1-200 | sort | uniq -c | sort -rn | head -"$1"; }
say "what macOS decided about screensharing.agent"; tcc 30
sudo sqlite3 "/Library/Application Support/com.apple.TCC/TCC.db" "select service,client,auth_value,auth_reason from access where client like '%screensharing%'"
say "username field, type"; start $A/RealApp.app --args user; nokvm type --text hello 2>&1 | tail -3; shot user
say "password field, type"; start $A/RealApp.app; nokvm type --text hello --enter 2>&1 | tail -3; sleep 1; mac cat /tmp/RealApp.out; shot pass
say "password field, after a click"; start $A/RealApp.app; nokvm click --x 450 --y 426 | tail -1; sleep 1; nokvm type --text hello 2>&1 | tail -2; nokvm key --shortcut return | tail -1; sleep 1; mac cat /tmp/RealApp.out; shot click
say "spotlight"; nokvm key --shortcut cmd+space 2>&1 | tail -2; sleep 2; shot spotlight
say "with accessibility and input monitoring allowed too"
for s in kTCCServiceAccessibility kTCCServiceListenEvent; do sudo sqlite3 "/Library/Application Support/com.apple.TCC/TCC.db" "INSERT OR REPLACE INTO access (service, client, client_type, auth_value, auth_reason, auth_version, indirect_object_identifier, flags) VALUES ('$s', 'com.apple.screensharing.agent', 0, 2, 4, 1, 'UNUSED', 0);"; done
sleep 2; start $A/RealApp.app; nokvm type --text hello 2>&1 | tail -1; nokvm key --shortcut return | tail -1; sleep 1; mac cat /tmp/RealApp.out; shot granted
say "tcc after"; tcc 30
exit 0
