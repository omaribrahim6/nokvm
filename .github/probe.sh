#!/usr/bin/env bash
# Throwaway probe: learns what a GitHub macOS runner lets us observe about permission prompts.
set -uo pipefail
mkdir -p probe-out
O="$PWD/probe-out"
say() { echo; echo "=== $*"; }

say "host"
sw_vers; id -un; stat -f %Su /dev/console; id -Gn

say "screen sharing"
PW="$(openssl rand -hex 12)"
OLDPW="$(sudo cat /etc/kcpassword 2>/dev/null | wc -c)"
echo "kcpassword bytes: $OLDPW"
sudo dscl . -passwd "/Users/$(id -un)" "$PW" && echo "password set" || echo "password NOT set"
sudo launchctl enable system/com.apple.screensharing
sudo launchctl bootstrap system /System/Library/LaunchDaemons/com.apple.screensharing.plist 2>&1 | head -2
sudo /System/Library/CoreServices/RemoteManagement/ARDAgent.app/Contents/Resources/kickstart -activate -configure -access -on -users "$(id -un)" -privs -all -restart -agent 2>&1 | tail -5
sleep 3
nc -z 127.0.0.1 5900 && echo "5900 open" || echo "5900 closed"

mkdir -p "$HOME/.config/t3nokvm"
(umask 077; printf '%s\n' "$PW" > "$HOME/.config/t3nokvm/ci.secret")
node dist/cli.js init --target ci --host 127.0.0.1 --user "$(id -un)" --policy autonomous-lab --password-file "$HOME/.config/t3nokvm/ci.secret"
node dist/cli.js doctor --target ci
node dist/cli.js screenshot --target ci --out "$O/01-desktop.png"

say "sample app"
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
<key>NSCalendarsFullAccessUsageDescription</key><string>Probe calendars</string>
<key>NSMicrophoneUsageDescription</key><string>Probe microphone</string>
</dict></plist>
EOF
cat > /tmp/probe.swift <<'EOF'
import AppKit
import AVFoundation
import Contacts
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let w = NSWindow(contentRect: NSRect(x: 200, y: 200, width: 420, height: 260), styleMask: [.titled], backing: .buffered, defer: false)
w.title = "ProbeApp"
let field = NSSecureTextField(frame: NSRect(x: 40, y: 100, width: 300, height: 24))
w.contentView!.addSubview(field)
w.makeKeyAndOrderFront(nil)
w.makeFirstResponder(field)
app.activate(ignoringOtherApps: true)
func note(_ s: String) { let p = "/tmp/probeapp.log"; let h = FileHandle(forWritingAtPath: p) ?? { FileManager.default.createFile(atPath: p, contents: nil); return FileHandle(forWritingAtPath: p)! }(); h.seekToEndOfFile(); h.write((s + "\n").data(using: .utf8)!) }
if CommandLine.arguments.contains("--no-prompts") { note("quiet") } else {
  CNContactStore().requestAccess(for: .contacts) { ok, _ in
    note("contacts=\(ok)")
    AVCaptureDevice.requestAccess(for: .audio) { ok in note("mic=\(ok)") }
  }
}
app.run()
EOF
swiftc -o "$APP/Contents/MacOS/ProbeApp" /tmp/probe.swift 2>&1 | tail -5
codesign -s - --force "$APP"
codesign -dv "$APP" 2>&1 | head -8

JXA="$(node -e 'const s=require("fs").readFileSync("src/macos/prompts.ts","utf8");process.stdout.write(s.split("LIST_WINDOWS_JXA = `")[1].split("`;")[0])')"
windows() { /usr/bin/osascript -l JavaScript -e "$JXA"; }

say "tcc allow/deny through Screen Sharing"
(/usr/bin/log stream --level debug --style compact --predicate 'process == "tccd" AND eventMessage BEGINSWITH "AUTHREQ"' > "$O/tcc.log" 2>&1 &)
(/usr/bin/log stream --level debug --style compact --predicate 'process == "authd" OR process == "SecurityAgent"' > "$O/authd.log" 2>&1 &)
sleep 3
for pass in left right; do
  rm -f /tmp/probeapp.log
  pkill -x ProbeApp; tccutil reset All dev.example.probeapp
  open "$APP"
  for n in 1 2 3; do
    sleep 5
    windows > "$O/windows-$pass-$n.json"
    node dist/cli.js screenshot --target ci --out "$O/tcc-$pass-$n.png"
    B="$(node -e '
      const w=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).filter(x=>x.onScreen&&/UserNotificationCenter|universalAccess|CoreServicesUIAgent/.test(x.ownerName));
      console.error(JSON.stringify(w));
      if(w[0]){const b=w[0].bounds;console.log(Math.round(b.x+b.width*(process.argv[2]==="left"?0.27:0.73)),Math.round(b.y+b.height-30))}' "$O/windows-$pass-$n.json" "$pass")"
    echo "$pass $n click at: $B"
    [ -z "$B" ] && continue
    set -- $B
    node dist/cli.js click --x "$1" --y "$2" --target ci
  done
  sleep 2
  echo "app says ($pass):"; cat /tmp/probeapp.log
done

say "tcc log"; tail -c 6000 "$O/tcc.log"
say "log show as this user"
/usr/bin/log show --last 2m --style compact --info --debug --predicate 'process == "tccd" AND eventMessage BEGINSWITH "AUTHREQ_PROMPTING"' 2>&1 | tail -5

say "admin prompt requester"
cat > /tmp/admin.plist <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>dev.example.admin</string><key>RunAtLoad</key><true/>
<key>ProgramArguments</key><array><string>/usr/bin/osascript</string><string>-e</string>
<string>do shell script "id -un > /tmp/admin.out" with prompt "probe" with administrator privileges</string></array></dict></plist>
EOF
launchctl bootstrap "gui/$(id -u)" /tmp/admin.plist
sleep 5
windows | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.stringify(JSON.parse(s).filter(w=>w.onScreen&&/SecurityAgent/.test(w.ownerName)))))'
node dist/cli.js screenshot --target ci --out "$O/admin.png"
node dist/cli.js unlock --target ci
sleep 3
echo "admin.out: $(cat /tmp/admin.out 2>&1)"
say "authd log"; grep -iE "osascript|evaluat|authoriz|client" "$O/authd.log" | tail -25
say "log show authd"
/usr/bin/log show --last 1m --style compact --predicate 'process == "authd"' 2>&1 | tail -12

say "third-party password field"
pkill -x ProbeApp; open "$APP" --args --no-prompts; sleep 4
ioreg -n Root -d1 -w0 | grep -o '"kCGSSessionSecureInputPID"=[0-9]*'
pgrep -x ProbeApp
lsappinfo info -only pid "$(lsappinfo front)"
node dist/cli.js screenshot --target ci --out "$O/secure-field.png"
P="$(pgrep -x ProbeApp)"
codesign -dv "$P" 2>&1 | head -8
codesign --verify -R='identifier "dev.example.probeapp"' "$P"; echo "verify by pid exit $?"
codesign -d -r- /Applications/Safari.app 2>&1 | tail -2
for a in "/Applications/Google Chrome.app" "/Applications/Firefox.app"; do [ -d "$a" ] && codesign -d -r- "$a" 2>&1 | tail -1; done
exit 0
