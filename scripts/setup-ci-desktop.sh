#!/usr/bin/env bash
# Gives a throwaway macOS CI machine a desktop that t3nokvm can control, as the target "ci".
#
# It creates a test user with a random password and signs that user in at the machine's own screen.
# On any other desktop macOS closes permission prompts at once. The runner's session keeps running
# in the background. Works on GitHub-hosted macos-15 and macos-26 runners.
# Usage: scripts/setup-ci-desktop.sh
set -euo pipefail

if [ "${CI:-}" != "true" ]; then
  echo "This creates an administrator account and turns on Screen Sharing. It only runs with CI=true." >&2
  exit 1
fi

TEST_USER="t3test"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CONFIG_DIR="${T3NOKVM_CONFIG_DIR:-$HOME/.config/t3nokvm}"
PASSWORD="$(openssl rand -hex 12)"

mkdir -p "$CONFIG_DIR" "$HOME/.ssh"
(umask 077; printf '%s\n' "$PASSWORD" > "$CONFIG_DIR/ci.secret")
sudo sysadminctl -addUser "$TEST_USER" -fullName "T3 Test" -password "$PASSWORD" -admin 2>/dev/null

# Remote Login with a key, and Screen Sharing with the test user's password.
[ -f "$HOME/.ssh/id_ed25519" ] || ssh-keygen -q -t ed25519 -N "" -f "$HOME/.ssh/id_ed25519"
sudo install -d -o "$TEST_USER" -g staff -m 700 "/Users/$TEST_USER/.ssh"
sudo install -o "$TEST_USER" -g staff -m 600 "$HOME/.ssh/id_ed25519.pub" "/Users/$TEST_USER/.ssh/authorized_keys"
sudo systemsetup -setremotelogin on >/dev/null
sudo dseditgroup -o edit -a "$TEST_USER" -t user com.apple.access_ssh 2>/dev/null || true
sudo defaults write /Library/Preferences/com.apple.RemoteManagement RestoreMachineState -bool NO
# macOS gives Screen Sharing these permissions when a person turns it on in System Settings, but not
# when a script does. Without them the screen stays black and input is ignored.
for service in kTCCServiceScreenCapture kTCCServicePostEvent; do
  sudo sqlite3 "/Library/Application Support/com.apple.TCC/TCC.db" "INSERT OR REPLACE INTO access (service, client, client_type, auth_value, auth_reason, auth_version, indirect_object_identifier, flags) VALUES ('$service', 'com.apple.screensharing.agent', 0, 2, 4, 1, 'UNUSED', 0);"
done
sudo launchctl enable system/com.apple.screensharing
sudo /System/Library/CoreServices/RemoteManagement/ARDAgent.app/Contents/Resources/kickstart \
  -activate -configure -allowAccessFor -allUsers -access -on -privs -all -restart -agent >/dev/null

HOST="$(ipconfig getifaddr en0)"
ssh-keyscan -T 10 "$HOST" >> "$HOME/.ssh/known_hosts" 2>/dev/null

# Skips the first-login setup screens.
ssh -o BatchMode=yes "$TEST_USER@$HOST" 'sh -s' <<'EOF'
for key in DidSeeCloudSetup DidSeeSiriSetup DidSeePrivacy DidSeeAppearanceSetup DidSeeScreenTime \
  DidSeeTouchIDSetup DidSeeAccessibility DidSeeApplePaySetup DidSeeActivationLock DidSeeTrueTone \
  DidSeeTermsOfAddress DidSeeIntelligence DidSeeLockdownMode; do
  defaults write com.apple.SetupAssistant "$key" -bool true
done
for key in LastSeenCloudProductVersion LastSeenDiagnosticsProductVersion LastSeenSiriProductVersion; do
  defaults write com.apple.SetupAssistant "$key" "$(sw_vers -productVersion)"
done
defaults write com.apple.SetupAssistant LastSeenBuddyBuildVersion "$(sw_vers -buildVersion)"
EOF

cat > "$CONFIG_DIR/config.json" <<EOF
{
  "version": 1,
  "defaultTarget": "ci",
  "targets": {
    "ci": {
      "id": "ci",
      "mode": "ssh",
      "host": "$HOST",
      "sshUser": "$TEST_USER",
      "policyMode": "full-access",
      "loginPasswordRef": { "source": "file", "path": "$CONFIG_DIR/ci.secret" }
    }
  }
}
EOF

# Shows a login window that asks for a name, on the machine's own screen.
sudo defaults write /Library/Preferences/com.apple.loginwindow SHOWFULLNAME -bool true
python3 -c 'import ctypes; ctypes.CDLL("/System/Library/PrivateFrameworks/login.framework/login").SACSwitchToLoginWindow()'
sleep 3

ROOT="$ROOT" TEST_USER="$TEST_USER" node --input-type=module <<'EOF'
const { loadConfig } = await import(`${process.env.ROOT}/dist/config/store.js`);
const { resolveSecret } = await import(`${process.env.ROOT}/dist/security/secrets.js`);
const { openRfbConnection } = await import(`${process.env.ROOT}/dist/transport/target.js`);
const target = loadConfig().targets.ci;
const { client, close } = await openRfbConnection(target);
await client.captureRawFrame();
// The login window drops keys while it is still appearing.
await new Promise((r) => setTimeout(r, 8000));
await client.typeText(process.env.TEST_USER, 40);
await client.pressShortcut("tab");
await client.typeText(resolveSecret(target.loginPasswordRef, "test user"), 40);
await client.pressShortcut("return");
await client.confirmInput();
close();
EOF

<<<<<<< HEAD
for _ in $(seq 1 30); do
  if ssh -o BatchMode=yes "$TEST_USER@$HOST" 'pgrep -u "$(id -u)" -x Dock' >/dev/null; then
=======
# A new desktop can take a minute before it sends its first picture.
for _ in $(seq 1 30); do
  if ssh -o BatchMode=yes "$TEST_USER@$HOST" 'pgrep -u "$(id -u)" -x Dock' >/dev/null &&
    node "$ROOT/dist/cli.js" screenshot --target ci --out "$(mktemp -d)/ready.png" >/dev/null 2>&1; then
>>>>>>> feat/permission-testing
    echo "The desktop of $TEST_USER is ready. Control it with \`t3nokvm --target ci\`."
    exit 0
  fi
  sleep 2
done
<<<<<<< HEAD
echo "The desktop of $TEST_USER did not appear within a minute." >&2
=======
echo "The desktop of $TEST_USER did not appear in time." >&2
>>>>>>> feat/permission-testing
exit 1
