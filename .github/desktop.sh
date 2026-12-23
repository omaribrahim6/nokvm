#!/usr/bin/env bash
# Throwaway experiment: which desktop shows permission prompts? Usage: desktop.sh <reset|switch|why>
set -uo pipefail
mkdir -p probe-out; O="$PWD/probe-out"; C="$HOME/.config/t3nokvm"; A=/Users/Shared
say() { echo; echo "=== $* ($(date +%T))"; }
nokvm() { node dist/cli.js "$@" --target ci; }
sessions() { ioreg -n Root -d1 -w0 | sed -n 's/.*"IOConsoleUsers" = //p' | tr '{' '\n' | grep -o '"kCGSSessionOnConsoleKey"=[A-Za-z]*\|"kCGSSessionUserNameKey"="[a-z0-9]*"\|"CGSSessionScreenIsLocked"=[A-Za-z]*' | tr '\n' ' '; echo; }
shot() { nokvm screenshot --out "$O/$1.png" 2>&1 | tail -1; }
swiftc -o /tmp/perm .github/perm.swift 2>&1 | grep error &
swiftc -o /tmp/switch .github/switch.swift 2>&1 | grep error &
say "second desktop"; [ "$1" = login-first ] && { wait; /tmp/switch loginwindow; sleep 3; sessions; }
bash scripts/setup-ci-desktop.sh; wait; sessions
mac() { ssh -o BatchMode=yes "t3test@$(ipconfig getifaddr en0)" "$@" < /dev/null; }
mkdir -p $A/PermApp.app/Contents/MacOS
cat > $A/PermApp.app/Contents/Info.plist <<P
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.example.PermApp</string><key>CFBundleName</key><string>PermApp</string>
<key>CFBundleExecutable</key><string>PermApp</string><key>CFBundlePackageType</key><string>APPL</string>
<key>NSContactsUsageDescription</key><string>Probe</string><key>NSMicrophoneUsageDescription</key><string>Probe</string><key>NSCameraUsageDescription</key><string>Probe</string>
</dict></plist>
P
cp /tmp/perm $A/PermApp.app/Contents/MacOS/PermApp; codesign -s - --force $A/PermApp.app
echo "contacts,mic" > /tmp/ask; chmod 644 /tmp/ask
prompt_test() { say "permission test $1"; time nokvm test-permissions --app $A/PermApp.app --out "$O/$1" --wait 6 2>&1; echo "app saw: $(tr '\n' ' ' < /tmp/perm.log)"; rm -f /tmp/perm.log 2>/dev/null; mac 'rm -f /tmp/perm.log'; }
case "$1" in
why)
  T="$(date '+%Y-%m-%d %H:%M:%S')"; prompt_test second
  /usr/bin/log show --start "$T" --style compact --info --debug --predicate 'process == "UserNotificationCenter" OR (process == "tccd" AND eventMessage CONTAINS[c] "prompt") OR eventMessage CONTAINS "CFUserNotification"' > "$O/unc.log"
  grep -v 'activating connection\|invalidated after\|CoreAnalytics' "$O/unc.log" | cut -c1-260 | grep -i 'consol\|cancel\|dismiss\|session\|terminat\|exit\|resign\|prompt\|respon' | head -60 ;;
reset)
  PW="$(openssl rand -hex 12)"
  sudo sysadminctl -resetPasswordFor runner -newPassword "$PW" -adminUser t3test -adminPassword "$(cat "$C/ci.secret")" 2>&1 | sed "s/$PW/<pw>/"
  dscl . -authonly runner "$PW"; echo "runner password works: exit $?"
  if dscl . -authonly runner "$PW"; then
    (umask 077; printf '%s\n' "$PW" > "$C/ci.secret")
    sed -i '' "s/\"sshUser\": \"t3test\"/\"sshUser\": \"runner\"/; s/\"mode\": \"ssh\"/\"mode\": \"local\"/" "$C/config.json"
    shot 1; sessions; shot 2; prompt_test console; sessions
  fi ;;
switch-after)
  /tmp/switch user "$(id -u t3test)"; sleep 4; sessions; shot 1
  nokvm unlock 2>&1 | tail -4 | cut -c1-200; sleep 3; sessions; shot 2
  prompt_test switched; sessions ;;
login-first)
  shot 1; nokvm unlock 2>&1 | tail -4 | cut -c1-200; sleep 5; sessions; shot 2
  prompt_test login; sessions ;;
trigger)
  mac 'cat > /tmp/p.plist <<P
<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>dev.example.trigger</string><key>RunAtLoad</key><true/><key>ProgramArguments</key><array><string>/usr/bin/osascript</string><string>-e</string><string>do shell script "true" with administrator privileges</string></array></dict></plist>
P
launchctl bootstrap gui/$(id -u) /tmp/p.plist'; sleep 5; shot 1
  mac "/usr/bin/log show --last 1m --style compact --info --debug --predicate 'process == \"SecurityAgent\" AND subsystem == \"com.apple.Authorization\"'" | cut -c1-240 | head -40
  echo "--- without --debug"; mac "/usr/bin/log show --last 1m --style compact --info --predicate 'process == \"SecurityAgent\" AND eventMessage CONTAINS \"path\"'" | cut -c1-240 | head
  echo "--- authd"; mac "/usr/bin/log show --last 1m --style compact --info --predicate 'process == \"authd\" AND (eventMessage CONTAINS \"osascript\" OR eventMessage CONTAINS \"client\")'" | cut -c1-240 | head
  nokvm unlock 2>&1 | tail -3 | cut -c1-200 ;;
esac
exit 0
