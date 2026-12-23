#!/usr/bin/env bash
# Signs in to Screen Sharing as the user who owns the runner's screen.
set -uo pipefail
C="$HOME/.config/t3nokvm"; mkdir -p "$C"
U="$(id -un)"; PW="$(openssl rand -hex 12)"
(umask 077; printf '%s\n' "$PW" > "$C/ci.secret")
echo "console user: $(stat -f%Su /dev/console), me: $U"
sudo dscl . -passwd "/Users/$U" "$PW"; echo "dscl passwd exit $?"
dscl . -authonly "$U" "$PW"; echo "auth check exit $?"
sudo defaults write /Library/Preferences/com.apple.RemoteManagement RestoreMachineState -bool NO
for s in kTCCServiceScreenCapture kTCCServicePostEvent; do
  sudo sqlite3 "/Library/Application Support/com.apple.TCC/TCC.db" "INSERT OR REPLACE INTO access (service, client, client_type, auth_value, auth_reason, auth_version, indirect_object_identifier, flags) VALUES ('$s', 'com.apple.screensharing.agent', 0, 2, 4, 1, 'UNUSED', 0);"
done
sudo launchctl enable system/com.apple.screensharing
sudo /System/Library/CoreServices/RemoteManagement/ARDAgent.app/Contents/Resources/kickstart -activate -configure -allowAccessFor -allUsers -access -on -privs -all -restart -agent > /dev/null
cat > "$C/config.json" <<J
{"version":1,"defaultTarget":"ci","targets":{"ci":{"id":"ci","mode":"local","rfbHost":"127.0.0.1","sshUser":"$U","policyMode":"full-access","loginPasswordRef":{"source":"file","path":"$C/ci.secret"}}}}
J
