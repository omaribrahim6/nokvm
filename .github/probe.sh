#!/usr/bin/env bash
# Throwaway probe: app logins and permission prompts on the CI desktop.
set -uo pipefail
mkdir -p probe-out
O="$PWD/probe-out"
C="$HOME/.config/t3nokvm"
say() { echo; echo "=== $*"; }
nokvm() { node dist/cli.js "$@" --target ci; }

say "ci desktop"
time bash scripts/setup-ci-desktop.sh || exit 1
mac() { ssh -o BatchMode=yes "t3test@$(ipconfig getifaddr en0)" "$@" < /dev/null; }
nokvm screenshot --out "$O/00.png" | tail -1

cat > /tmp/login.swift <<'EOF'
import AppKit
let name = Bundle.main.infoDictionary!["CFBundleName"] as! String
let app = NSApplication.shared
app.setActivationPolicy(.regular)
class D: NSObject {
  let user = NSTextField(frame: NSRect(x: 20, y: 70, width: 260, height: 24))
  let pass = NSSecureTextField(frame: NSRect(x: 20, y: 30, width: 260, height: 24))
  @objc func submit() { try? "user=\(user.stringValue) pass=\(pass.stringValue)\n".write(toFile: "/tmp/\(name).out", atomically: true, encoding: .utf8) }
}
let d = D()
let w = NSWindow(contentRect: NSRect(x: 300, y: 300, width: 300, height: 120), styleMask: [.titled], backing: .buffered, defer: false)
w.title = name
w.contentView!.addSubview(d.user); w.contentView!.addSubview(d.pass)
d.pass.target = d; d.pass.action = #selector(D.submit)
w.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
w.makeFirstResponder(CommandLine.arguments.last == "user" ? d.user : d.pass)
app.run()
EOF
A=/Users/Shared
make_app() { # name binary extra-plist
  mkdir -p "$A/$1.app/Contents/MacOS"
  cat > "$A/$1.app/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.example.$1</string>
<key>CFBundleName</key><string>$1</string>
<key>CFBundleExecutable</key><string>$1</string>
<key>CFBundlePackageType</key><string>APPL</string>
${3:-}
</dict></plist>
EOF
  cp "$2" "$A/$1.app/Contents/MacOS/$1"
  codesign -s - --force "$A/$1.app" 2>/dev/null
}
swiftc -o /tmp/login /tmp/login.swift
make_app RealApp /tmp/login
make_app FakeApp /tmp/login
SECRET="Pa55-$(openssl rand -hex 4)"
(umask 077; printf '%s\n' "$SECRET" > "$C/ci.real.secret")
script -q /dev/null node dist/cli.js app-login add --name real --app "$A/RealApp.app" --password-file "$C/ci.real.secret" --target ci | head -2

got() { mac "cat /tmp/$1.out 2>/dev/null; rm -f /tmp/$1.out" | sed "s/$SECRET/<the saved password>/"; }
try() { nokvm app-login fill --name real 2>&1 | tail -3; sleep 1; echo "RealApp received: $(got RealApp)"; echo "FakeApp received: $(got FakeApp)"; }
start() { mac "pkill -x RealApp; pkill -x FakeApp; sleep 1; open $*; sleep 3"; }

say "right app, password field: must type"
start "$A/RealApp.app"; nokvm screenshot --out "$O/login.png" > /dev/null; try
say "right app, username field: must refuse"
start "$A/RealApp.app --args user"; try
say "other app, password field: must refuse"
start "$A/FakeApp.app"; try
say "right app behind another app with a password field: must refuse"
start "$A/RealApp.app"; mac "open $A/FakeApp.app; sleep 3"; try
say "right app behind Finder: must refuse"
start "$A/RealApp.app"; mac "open -a Finder; sleep 3"; try
say "audit log contains the password this many times"
grep -c "$SECRET" "$C/audit.jsonl"
mac "pkill -x RealApp; pkill -x FakeApp"

say "permission prompts"
cat > /tmp/perm.swift <<'EOF'
import AppKit
import AVFoundation
import Contacts
import CoreGraphics
import CoreLocation
import EventKit
import Photos
import UserNotifications
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let w = NSWindow(contentRect: NSRect(x: 40, y: 40, width: 300, height: 120), styleMask: [.titled], backing: .buffered, defer: false)
w.title = "PermApp"
w.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
func note(_ s: String) { let p = "/tmp/perm.log"; if !FileManager.default.fileExists(atPath: p) { FileManager.default.createFile(atPath: p, contents: nil) }; let h = FileHandle(forWritingAtPath: p)!; h.seekToEndOfFile(); h.write((s + "\n").data(using: .utf8)!) }
let loc = CLLocationManager()
for what in CommandLine.arguments.last!.split(separator: ",").map(String.init) { DispatchQueue.global().async {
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
  case "location": DispatchQueue.main.async { loc.requestWhenInUseAuthorization() }
  case "notifications": UNUserNotificationCenter.current().requestAuthorization(options: [.alert]) { ok, _ in note("\(what)=\(ok)") }
  default: note("none")
  }
} }
app.run()
EOF
swiftc -o /tmp/perm /tmp/perm.swift 2>&1 | grep error
usage() { for k in NSContactsUsageDescription NSRemindersFullAccessUsageDescription NSCalendarsFullAccessUsageDescription NSMicrophoneUsageDescription NSCameraUsageDescription NSPhotoLibraryUsageDescription NSAppleEventsUsageDescription NSLocationUsageDescription; do echo "<key>$k</key><string>Probe $k</string>"; done; }
make_app PermApp /tmp/perm "$(usage)"

node -e 'const s=require("fs").readFileSync("src/macos/prompts.ts","utf8");process.stdout.write(s.split("LIST_WINDOWS_JXA = `")[1].split("`;")[0])' > /tmp/list.js
chmod 644 /tmp/list.js
prompts() { mac "/usr/bin/osascript -l JavaScript /tmp/list.js" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.stringify(JSON.parse(s).filter(w=>w.onScreen&&/UserNotificationCenter|universalAccess|CoreServicesUIAgent|CoreLocation|SecurityAgent|NotificationCenter|System Settings/.test(w.ownerName)).map(w=>({n:w.number,o:w.ownerName,l:w.layer,b:w.bounds})))))'; }
echo "tccutil before first launch: $(mac 'tccutil reset All dev.example.PermApp' 2>&1)"
echo "after lsregister: $(mac "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f $A/PermApp.app; tccutil reset All dev.example.PermApp" 2>&1)"
ask() { START="$(mac "rm -f /tmp/perm.log; pkill -x PermApp; sleep 0.5; tccutil reset All dev.example.PermApp >/dev/null 2>&1; date '+%Y-%m-%d %H:%M:%S'; open $A/PermApp.app --args $1; sleep 3.5" | head -1)"; }
outcome() { sleep 1.5; echo "app: $(mac 'cat /tmp/perm.log 2>/dev/null' | tr '\n' ' ')"; mac "time /usr/bin/log show --start '$START' --style compact --predicate 'process == \"tccd\" AND (eventMessage BEGINSWITH \"AUTHREQ_PROMPTING\" OR eventMessage BEGINSWITH \"AUTHREQ_RESULT\")'" > /tmp/t.log 2>/tmp/t.time; node -e '
const l=require("fs").readFileSync("/tmp/t.log","utf8").split("\n");const ids=new Set(l.filter(x=>/PROMPTING.*PermApp/.test(x)).map(x=>/msgID=([\d.]+)/.exec(x)[1]));
for(const x of l){const m=/msgID=([\d.]+)/.exec(x);if(m&&ids.has(m[1]))console.log("  "+x.slice(0,260))}'; grep real /tmp/t.time; }

cat > /tmp/keep.mjs <<EOF
import { loadConfig } from "$PWD/dist/config/store.js";
import { openRfbConnection } from "$PWD/dist/transport/target.js";
const { client } = await openRfbConnection(loadConfig().targets.ci);
console.log("viewer connected");
for (;;) { await client.captureRawFrame(15000).catch((e) => console.log(String(e))); await new Promise((r) => setTimeout(r, 10000)); }
EOF
say "contacts with no viewer connected"
ask contacts; prompts; outcome
node /tmp/keep.mjs > "$O/keep.log" 2>&1 &
KEEP=$!
sleep 6; cat "$O/keep.log"
for what in contacts calendar reminders mic camera photos desktop automation screen accessibility location notifications; do
  say "$what: left, then right"
  for side in left right; do
    ask "$what"
    prompts | tee /tmp/w.json
    [ "$side" = left ] && nokvm screenshot --out "$O/$what.png" > /dev/null
    P="$(node -e '
      const w=JSON.parse(require("fs").readFileSync("/tmp/w.json","utf8")).find(x=>/UserNotificationCenter|universalAccess|CoreServicesUIAgent|CoreLocation/.test(x.o));
      if(w){const b=w.b;console.log(Math.round(b.x+b.width*(process.argv[1]==="left"?0.27:0.73)),Math.round(b.y+b.height-30))}' "$side")"
    [ -z "$P" ] && { outcome; continue; }
    set -- $P
    nokvm click --x "$1" --y "$2" > /dev/null
    echo "clicked $side ($1,$2)"; outcome
    echo "left on screen: $(prompts)"
  done
done
say "three at once"
ask contacts,mic,camera; prompts; nokvm screenshot --out "$O/three.png" > /dev/null; outcome
for key in return escape; do
  say "contacts answered with $key"
  ask contacts; nokvm key --shortcut "$key" > /dev/null; outcome
done
mac "pkill -x PermApp"
kill $KEEP; cat "$O/keep.log"
exit 0
