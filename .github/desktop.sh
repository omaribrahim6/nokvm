#!/usr/bin/env bash
# Throwaway experiment: which desktop shows permission prompts? Usage: desktop.sh <reset|switch|why>
set -uo pipefail
mkdir -p probe-out; O="$PWD/probe-out"; C="$HOME/.config/t3nokvm"; A=/Users/Shared
say() { echo; echo "=== $* ($(date +%T))"; }
nokvm() { node dist/cli.js "$@" --target ci; }
sessions() { ioreg -n Root -d1 -w0 | sed -n 's/.*"IOConsoleUsers" = //p' | tr '{' '\n' | grep -o '"kCGSSessionOnConsoleKey"=[A-Za-z]*\|"kCGSSessionUserNameKey"="[a-z0-9]*"\|"CGSSessionScreenIsLocked"=[A-Za-z]*' | tr '\n' ' '; echo; }
shot() { nokvm screenshot --out "$O/$1.png" 2>&1 | tail -1; }
swiftc -o /tmp/perm .github/perm.swift 2>&1 | grep error &
say "second desktop"; bash scripts/setup-ci-desktop.sh || { sessions; shot failed; exit 1; }; wait; sessions
mac() { ssh -o BatchMode=yes "t3test@$(ipconfig getifaddr en0)" "$@" < /dev/null; }
mkdir -p $A/PermApp.app/Contents/MacOS
cat > $A/PermApp.app/Contents/Info.plist <<P
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.example.PermApp</string><key>CFBundleName</key><string>PermApp</string>
<key>CFBundleExecutable</key><string>PermApp</string><key>CFBundlePackageType</key><string>APPL</string>
<key>NSContactsUsageDescription</key><string>Probe</string><key>NSMicrophoneUsageDescription</key><string>Probe</string><key>NSCameraUsageDescription</key><string>Probe</string><key>NSCalendarsFullAccessUsageDescription</key><string>Probe</string><key>NSRemindersFullAccessUsageDescription</key><string>Probe</string><key>NSPhotoLibraryUsageDescription</key><string>Probe</string><key>NSAppleEventsUsageDescription</key><string>Probe</string><key>NSLocationUsageDescription</key><string>Probe</string>
</dict></plist>
P
cp /tmp/perm $A/PermApp.app/Contents/MacOS/PermApp; codesign -s - --force $A/PermApp.app
echo "contacts,mic" > /tmp/ask; chmod 644 /tmp/ask
prompt_test() { say "permission test $1"; time nokvm test-permissions --app $A/PermApp.app --out "$O/$1" --wait 6 2>&1; echo "app saw: $(tr '\n' ' ' < /tmp/perm.log)"; rm -f /tmp/perm.log 2>/dev/null; mac 'rm -f /tmp/perm.log'; }
shot desktop
case "$1" in
basic) prompt_test contacts-mic ;;
many) echo "calendar,reminders,camera,photos" > /tmp/ask; prompt_test many ;;
special) for w in automation desktop screen accessibility location notifications; do echo $w > /tmp/ask; prompt_test $w; done ;;
esac
exit 0
