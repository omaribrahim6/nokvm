#!/usr/bin/env bash
# Throwaway probe. Usage: probe.sh <console|second> <login|permissions|special>
set -uo pipefail
mkdir -p probe-out; O="$PWD/probe-out"; C="$HOME/.config/t3nokvm"; A=/Users/Shared
say() { echo; echo "=== $* ($(date +%T))"; }
nokvm() { node dist/cli.js "$@" --target ci; }
say "desktop: $1"
if [ "$1" = console ]; then bash .github/console.sh; mac() { bash -c "$*" < /dev/null; }
else bash scripts/setup-ci-desktop.sh; mac() { ssh -o BatchMode=yes "t3test@$(ipconfig getifaddr en0)" "$@" < /dev/null; }; fi
sessions() { ioreg -n Root -d1 -w0 | sed -n 's/.*"IOConsoleUsers" = //p' | tr '{' '\n' | grep -o '"kCGSSessionOnConsoleKey"=[A-Za-z]*\|"kCGSSessionUserNameKey"="[a-z0-9]*"\|"CGSSessionScreenIsLocked"=[A-Za-z]*\|"kCGSSessionSecureInputPID"=[0-9]*' | tr '\n' ' '; echo; }
shot() { nokvm screenshot --out "$O/$1.png" 2>&1 | tail -1; }
sessions; shot 00; sleep 2; sessions; shot 01
make_app() {
  mkdir -p "$A/$1.app/Contents/MacOS"
  cat > "$A/$1.app/Contents/Info.plist" <<P
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.example.$1</string><key>CFBundleName</key><string>$1</string>
<key>CFBundleExecutable</key><string>$1</string><key>CFBundlePackageType</key><string>APPL</string>
${3:-}</dict></plist>
P
  cp "$2" "$A/$1.app/Contents/MacOS/$1"; codesign -s - --force "$A/$1.app" 2>/dev/null
}
if [ "$2" = login ]; then
  swiftc -o /tmp/login .github/login.swift
  make_app RealApp /tmp/login; make_app FakeApp /tmp/login
  SECRET="Pa55-$(openssl rand -hex 4)"; (umask 077; printf '%s\n' "$SECRET" > "$C/ci.real.secret")
  script -q /dev/null node dist/cli.js app-login add --name real --app "$A/RealApp.app" --password-file "$C/ci.real.secret" --target ci | head -2
  got() { mac "cat /tmp/$1.out 2>/dev/null; rm -f /tmp/$1.out" | sed "s/$SECRET/<the saved password>/"; }
  front() { mac 'lsappinfo info -only name "$(lsappinfo front)"'; }
  try() { echo "in front: $(front)"; nokvm app-login fill --name real 2>&1 | tail -3; sleep 1; echo "RealApp received: $(got RealApp)"; echo "FakeApp received: $(got FakeApp)"; sessions; shot "$1"; }
  start() { mac "pkill -x RealApp; pkill -x FakeApp; sleep 1; open $*; sleep 3"; }
  say "right app: must type"; start "$A/RealApp.app"; shot 1-before; try 1-after
  say "right app, second time: must type"; start "$A/RealApp.app"; try 2-after
  say "username field: must refuse"; start "$A/RealApp.app --args user"; try 3
  say "other app: must refuse"; start "$A/FakeApp.app"; try 4
  say "right app behind other app"; start "$A/RealApp.app"; mac "open $A/FakeApp.app; sleep 3"; shot 5-before; try 5
  say "right app behind Finder: must refuse"; start "$A/RealApp.app"; mac "open -a Finder; sleep 3"; try 6
  say "right app again: must type"; start "$A/RealApp.app"; try 7
  echo "times the password is in the audit log: $(grep -c "$SECRET" "$C/audit.jsonl")"
  exit 0
fi
swiftc -o /tmp/perm .github/perm.swift 2>&1 | grep error
usage() { for k in NSContactsUsageDescription NSRemindersFullAccessUsageDescription NSCalendarsFullAccessUsageDescription NSMicrophoneUsageDescription NSCameraUsageDescription NSPhotoLibraryUsageDescription NSAppleEventsUsageDescription NSLocationUsageDescription; do echo "<key>$k</key><string>Probe $k</string>"; done; }
make_app PermApp /tmp/perm "$(usage)"
test_perms() { say "$1"; echo "$1" > /tmp/ask; chmod 644 /tmp/ask; rm -f /tmp/perm.log; T="$(date '+%Y-%m-%d %H:%M:%S')"; time nokvm test-permissions --app "$A/PermApp.app" --out "$O/$2" 2>&1; echo "app saw: $(tr '\n' ' ' < /tmp/perm.log)"; }
tcc() { /usr/bin/log show --start "$T" --style compact --info --predicate 'process == "tccd" AND eventMessage CONTAINS "PermApp"' | cut -c1-420 | grep -v AUTHREQ_ATTRIBUTION | head -"$1"; }
if [ "$2" = permissions ]; then
  test_perms contacts contacts
  say "UserNotificationCenter log"; /usr/bin/log show --start "$T" --style compact --info --predicate 'process == "UserNotificationCenter"' | cut -c1-300 | head -30
  test_perms contacts,calendar,reminders,mic,camera many
  test_perms photos,desktop,automation other
  tcc 20
else
  for w in screen accessibility location notifications; do test_perms $w $w; tcc 14; done
fi
exit 0
