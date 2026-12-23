#!/usr/bin/env bash
# Throwaway probe 2: what do permission prompts look like, and what does macOS log when one is answered?
set -uo pipefail
mkdir -p probe-out
O="$PWD/probe-out"
say() { echo; echo "=== $*"; }

sed -i '' 's/if (offered.includes(SEC_APPLE_DH) /if (!offered /' dist/rfb/client.js; grep 'if (!offered' dist/rfb/client.js
say "screen sharing with a throwaway VNC password"
PW="$(openssl rand -hex 4)"
for s in kTCCServicePostEvent kTCCServiceScreenCapture; do
  sudo sqlite3 "/Library/Application Support/com.apple.TCC/TCC.db" "INSERT OR REPLACE INTO access (service,client,client_type,auth_value,auth_reason,auth_version,indirect_object_identifier,flags) VALUES ('$s','com.apple.screensharing.agent',0,2,4,1,'UNUSED',0);" && echo "granted $s"
done
sudo launchctl enable system/com.apple.screensharing
sudo /System/Library/CoreServices/RemoteManagement/ARDAgent.app/Contents/Resources/kickstart -activate -configure -access -on -clientopts -setvnclegacy -vnclegacy yes -setvncpw -vncpw "$PW" -users "$(id -un)" -privs -all -restart -agent 2>&1 | tail -3
sleep 4
mkdir -p "$HOME/.config/t3nokvm"
(umask 077; printf '%s\n' "$PW" > "$HOME/.config/t3nokvm/ci.secret")
node dist/cli.js init --target ci --host 127.0.0.1 --user "$(id -un)" --policy autonomous-lab --password-file "$HOME/.config/t3nokvm/ci.secret" --rfb-allow-insecure-auth true > /dev/null
node dist/cli.js screenshot --target ci --out "$O/00-desktop.png"

(cd native/macos-helper && swift build -c release 2>&1 | tail -1)
HELPER="$PWD/native/macos-helper/.build/release/t3nokvm-macos"

APP="$HOME/ProbeApp.app"
mkdir -p "$APP/Contents/MacOS"
cat > "$APP/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.example.probeapp</string>
<key>CFBundleName</key><string>ProbeApp</string>
<key>CFBundleExecutable</key><string>ProbeApp</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>NSContactsUsageDescription</key><string>Probe contacts</string>
<key>NSRemindersFullAccessUsageDescription</key><string>Probe reminders</string>
<key>NSCalendarsFullAccessUsageDescription</key><string>Probe calendars with a much longer explanation that has to wrap over several lines in the prompt</string>
<key>NSMicrophoneUsageDescription</key><string>Probe microphone</string>
<key>NSCameraUsageDescription</key><string>Probe camera</string>
<key>NSPhotoLibraryUsageDescription</key><string>Probe photos</string>
<key>NSAppleEventsUsageDescription</key><string>Probe automation</string>
<key>NSLocationUsageDescription</key><string>Probe location</string>
</dict></plist>
EOF
cat > /tmp/probe.swift <<'EOF'
import AppKit
import AVFoundation
import Contacts
import CoreGraphics
import CoreLocation
import EventKit
import Photos
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let w = NSWindow(contentRect: NSRect(x: 40, y: 40, width: 300, height: 120), styleMask: [.titled], backing: .buffered, defer: false)
w.title = "ProbeApp"
w.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
func note(_ s: String) { let p = "/tmp/probeapp.log"; if !FileManager.default.fileExists(atPath: p) { FileManager.default.createFile(atPath: p, contents: nil) }; let h = FileHandle(forWritingAtPath: p)!; h.seekToEndOfFile(); h.write((s + "\n").data(using: .utf8)!) }
let what = CommandLine.arguments.last ?? ""
DispatchQueue.global().async {
  switch what {
  case "contacts": CNContactStore().requestAccess(for: .contacts) { ok, _ in note("\(what)=\(ok)") }
  case "calendar": EKEventStore().requestFullAccessToEvents { ok, _ in note("\(what)=\(ok)") }
  case "reminders": EKEventStore().requestFullAccessToReminders { ok, _ in note("\(what)=\(ok)") }
  case "mic": AVCaptureDevice.requestAccess(for: .audio) { ok in note("\(what)=\(ok)") }
  case "camera": AVCaptureDevice.requestAccess(for: .video) { ok in note("\(what)=\(ok)") }
  case "photos": PHPhotoLibrary.requestAuthorization(for: .readWrite) { s in note("\(what)=\(s.rawValue)") }
  case "desktop": let r = try? FileManager.default.contentsOfDirectory(atPath: NSHomeDirectory() + "/Desktop"); note("\(what)=\(r != nil)")
  case "automation": var e: NSDictionary?; NSAppleScript(source: "tell application \"Finder\" to get name of home")?.executeAndReturnError(&e); note("\(what)=\(e == nil)")
  case "screen": note("\(what)=\(CGRequestScreenCaptureAccess())")
  case "accessibility": note("\(what)=\(AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary))")
  default: note("none")
  }
}
app.run()
EOF
swiftc -o "$APP/Contents/MacOS/ProbeApp" /tmp/probe.swift 2>&1 | grep error
codesign -s - --force "$APP" 2>/dev/null

JXA="$(node -e 'const s=require("fs").readFileSync("src/macos/prompts.ts","utf8");process.stdout.write(s.split("LIST_WINDOWS_JXA = `")[1].split("`;")[0])')"
prompts() { /usr/bin/osascript -l JavaScript -e "$JXA" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.stringify(JSON.parse(s).filter(w=>w.onScreen&&w.layer>0&&!/Window Server|Dock|Control Cent|SystemUIServer|Spotlight|TextInput|NotificationCenter$/.test(w.ownerName)||/UserNotificationCenter/.test(w.ownerName)).map(w=>({o:w.ownerName,p:w.ownerPath,l:w.layer,b:w.bounds})))))'; }
ask() { rm -f /tmp/probeapp.log; pkill -x ProbeApp; sleep 0.5; tccutil reset All dev.example.probeapp >/dev/null 2>&1; START="$(date '+%Y-%m-%d %H:%M:%S')"; open "$APP" --args "$1"; sleep 4; }
outcome() { sleep 2; echo "app: $(cat /tmp/probeapp.log 2>/dev/null || echo '(no answer)')"; /usr/bin/log show --start "$START" --style compact --predicate 'process == "tccd" AND (eventMessage BEGINSWITH "AUTHREQ_PROMPTING" OR eventMessage BEGINSWITH "AUTHREQ_RESULT")' 2>/dev/null > /tmp/t.log; node -e '
const l=require("fs").readFileSync("/tmp/t.log","utf8").split("\n");const ids=new Set(l.filter(x=>/PROMPTING.*probeapp/.test(x)).map(x=>/msgID=([\d.]+)/.exec(x)[1]));
for(const x of l){const m=/msgID=([\d.]+)/.exec(x);if(m&&ids.has(m[1]))console.log("  "+x.slice(0,330))}'; }

for what in contacts calendar reminders mic camera photos desktop automation screen accessibility; do
  say "$what: left, then right"
  for side in left right; do
    ask "$what"
    prompts | tee /tmp/w.json
    [ "$side" = left ] && node dist/cli.js screenshot --target ci --out "$O/$what.png" > /dev/null
    [ "$side" = left ] && "$HELPER" inspect-prompts
    P="$(node -e '
      const w=JSON.parse(require("fs").readFileSync("/tmp/w.json","utf8")).find(x=>/UserNotificationCenter|universalAccess|CoreServicesUIAgent/.test(x.o));
      if(w){const b=w.b;console.log(Math.round(b.x+b.width*(process.argv[1]==="left"?0.27:0.73)),Math.round(b.y+b.height-30))}' "$side")"
    [ -z "$P" ] && { outcome; continue; }
    set -- $P
    node dist/cli.js click --x "$1" --y "$2" --target ci > /dev/null
    echo "clicked $side ($1,$2)"; outcome
  done
done

for key in return escape; do
  say "contacts answered with $key"
  ask contacts; node dist/cli.js key --shortcut "$key" --target ci > /dev/null; outcome
done
pkill -x ProbeApp
exit 0
