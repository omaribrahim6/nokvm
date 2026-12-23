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
raw) # what macOS logs and shows for one kind of prompt
  w="$2"; echo "$w" > /tmp/ask; mac "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f $A/PermApp.app; tccutil reset All dev.example.PermApp"
  T="$(date '+%Y-%m-%d %H:%M:%S')"; mac "open $A/PermApp.app; sleep 4"; shot asked
  node -e 'const s=require("fs").readFileSync("src/macos/prompts.ts","utf8");process.stdout.write(s.split("LIST_WINDOWS_JXA = `")[1].split("`;")[0])' > /tmp/list.js; chmod 644 /tmp/list.js
  mac "/usr/bin/osascript -l JavaScript /tmp/list.js" > /tmp/w.json
  node -e 'const w=JSON.parse(require("fs").readFileSync("/tmp/w.json"));for(const x of w.filter(x=>x.onScreen&&!/Dock|Finder|WindowManager|Wallpaper|Window Server/.test(x.ownerName)))console.log(x.ownerName,x.layer,JSON.stringify(x.bounds));const p=w.find(x=>x.onScreen&&/UserNotificationCenter|universalAccess|CoreLocation|CoreServicesUIAgent/.test(x.ownerName));if(p)console.log("CLICK",Math.round(p.bounds.x+p.bounds.width*(p.ownerName=="universalAccessAuthWarn"?0.9:0.27)),Math.round(p.bounds.y+p.bounds.height-30))' | tee /tmp/w.txt
  set -- $(grep CLICK /tmp/w.txt); [ -n "${2:-}" ] && nokvm click --x "$2" --y "$3" | tail -2; sleep 2; shot answered
  echo "app saw: $(tr '\n' ' ' < /tmp/perm.log)"
  /usr/bin/log show --start "$T" --style compact --predicate 'process == "tccd" AND (eventMessage BEGINSWITH "AUTHREQ_PROMPTING" OR eventMessage BEGINSWITH "AUTHREQ_RESULT")' | cut -c1-420 | tail -25
  echo "--- everything about the app"; /usr/bin/log show --start "$T" --style compact --predicate 'process == "tccd" AND eventMessage CONTAINS "dev.example.PermApp"' | grep -o 'AUTHREQ_[A-Z]*.*\|Prompt.*\|prompt.*\|Publishing.*' | cut -c1-260 | sort | uniq -c | sort -rn | head -14 ;;
special) for w in automation desktop screen accessibility location notifications; do echo $w > /tmp/ask; prompt_test $w; done ;;
esac
exit 0
