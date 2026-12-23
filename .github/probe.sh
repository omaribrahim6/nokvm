#!/usr/bin/env bash
# Throwaway probe: does an app login reach only the enrolled app's password field?
set -uo pipefail
mkdir -p probe-out
O="$PWD/probe-out"
say() { echo; echo "=== $*"; }
C="$HOME/.config/t3nokvm"
nokvm() { node dist/cli.js "$@" --target ci; }

sed -i '' 's/if (offered.includes(SEC_APPLE_DH) /if (!offered /' dist/rfb/client.js; grep 'if (!offered' dist/rfb/client.js
say "screen sharing with a throwaway VNC password"
PW="$(openssl rand -hex 4)"
for s in kTCCServicePostEvent kTCCServiceScreenCapture; do
  sudo sqlite3 "/Library/Application Support/com.apple.TCC/TCC.db" "INSERT OR REPLACE INTO access (service,client,client_type,auth_value,auth_reason,auth_version,indirect_object_identifier,flags) VALUES ('$s','com.apple.screensharing.agent',0,2,4,1,'UNUSED',0);" && echo "granted $s"
done
sudo launchctl enable system/com.apple.screensharing
sudo /System/Library/CoreServices/RemoteManagement/ARDAgent.app/Contents/Resources/kickstart -activate -configure -access -on -clientopts -setvnclegacy -vnclegacy yes -setvncpw -vncpw "$PW" -users "$(id -un)" -privs -all -restart -agent 2>&1 | tail -1
sleep 4
mkdir -p "$C"
(umask 077; printf '%s\n' "$PW" > "$C/ci.secret")
script -q /dev/null node dist/cli.js init --target ci --host 127.0.0.1 --user "$(id -un)" --policy full-access --password-file "$C/ci.secret" --rfb-allow-insecure-auth true | tail -2
nokvm policy

cat > /tmp/login.swift <<'EOF'
import AppKit
let name = Bundle.main.infoDictionary!["CFBundleName"] as! String
let app = NSApplication.shared
app.setActivationPolicy(.regular)
class D: NSObject, NSTextFieldDelegate {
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
make_app() {
  mkdir -p "$HOME/$1.app/Contents/MacOS"
  cat > "$HOME/$1.app/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.example.$1</string>
<key>CFBundleName</key><string>$1</string>
<key>CFBundleExecutable</key><string>$1</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
EOF
  cp /tmp/login "$HOME/$1.app/Contents/MacOS/$1"
  codesign -s - --force "$HOME/$1.app" 2>/dev/null
}
swiftc -o /tmp/login /tmp/login.swift
make_app RealApp
make_app FakeApp

say "enroll"
nokvm app-login add --name real --app "$HOME/RealApp.app" < /dev/null
script -q /dev/null node dist/cli.js app-login add --name real --app "$HOME/RealApp.app" --password-file "$C/ci.real.secret" --target ci
for b in "/Applications/Safari.app" "/Applications/Google Chrome.app" "/Applications/Firefox.app"; do
  echo "-- $b"; script -q /dev/null node dist/cli.js app-login add --name web --app "$b" --target ci
done
echo "-- a normal Apple app"; script -q /dev/null node dist/cli.js app-login add --name mail --app /System/Applications/Mail.app --target ci
nokvm app-login
SECRET="Pa55-$(openssl rand -hex 4)"
(umask 077; printf '%s\n' "$SECRET" > "$C/ci.real.secret")

try() { echo "in front: $(lsappinfo info -only name "$(lsappinfo front)")"; nokvm app-login fill --name real 2>&1 | tail -6; sleep 1; echo "RealApp received: $(sed "s/$SECRET/<the saved password>/" /tmp/RealApp.out 2>/dev/null || echo nothing)"; echo "FakeApp received: $(sed "s/$SECRET/<the saved password>/" /tmp/FakeApp.out 2>/dev/null || echo nothing)"; rm -f /tmp/RealApp.out /tmp/FakeApp.out; }
start() { pkill -x RealApp; pkill -x FakeApp; sleep 1; open "$@"; sleep 3; }

say "right app, password field: must type"
start "$HOME/RealApp.app"; nokvm screenshot --out "$O/right.png" > /dev/null; try
say "right app, username field: must refuse"
start "$HOME/RealApp.app" --args user; try
say "other app, password field: must refuse"
start "$HOME/FakeApp.app"; try
say "right app behind another app with a password field: must refuse"
start "$HOME/RealApp.app"; open "$HOME/FakeApp.app"; sleep 3; try
say "right app behind Finder: must refuse"
start "$HOME/RealApp.app"; open -a Finder; sleep 3; try
say "after a rebuild of the app with another signature: must refuse"
pkill -x RealApp; sed 's/x: 300/x: 310/' /tmp/login.swift > /tmp/login2.swift; swiftc -o /tmp/login /tmp/login2.swift; make_app RealApp; start "$HOME/RealApp.app"; try
say "password in the audit log?"
grep -rc "$SECRET" "$HOME/.local/state/t3nokvm" "$C/config.json" 2>/dev/null
pkill -x RealApp; pkill -x FakeApp
exit 0
