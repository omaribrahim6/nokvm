#!/usr/bin/env bash
# Throwaway probe: which desktop does Screen Sharing show on a runner, and can a test user get one?
set -uo pipefail
mkdir -p probe-out
O="$PWD/probe-out"
say() { echo; echo "=== $*"; }
state() { ioreg -n Root -d1 -a | plutil -convert json -o - - 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);console.log(JSON.stringify((Array.isArray(j)?j[0]:j).IOConsoleUsers))}catch(e){console.log("no json",s.slice(0,100))}})'; ioreg -n Root -d1 -w0 | grep -o -e "IOConsoleLocked. = [A-Za-z]*" -e "[A-Za-z]*SecureInputPID.=[0-9]*"; }

say "before"
id -un; id -F; stat -f %Su /dev/console; who; dscl . -list /Users UniqueID | awk '$2>=500'
state
screencapture -x "$O/capture-before.png"
defaults -currentHost read com.apple.screensaver 2>/dev/null
sysadminctl -screenLock status 2>&1

for s in kTCCServicePostEvent kTCCServiceScreenCapture; do
  sudo sqlite3 "/Library/Application Support/com.apple.TCC/TCC.db" "INSERT OR REPLACE INTO access (service,client,client_type,auth_value,auth_reason,auth_version,indirect_object_identifier,flags) VALUES ('$s','com.apple.screensharing.agent',0,2,4,1,'UNUSED',0);" && echo "granted $s"
done

say "test user"
PW="$(openssl rand -hex 8)"
sudo sysadminctl -addUser t3test -fullName "T3 Test" -password "$PW" -admin 2>&1 | grep -v "$PW" | tail -3
sudo dseditgroup -o edit -a t3test -t user com.apple.access_ssh 2>/dev/null
sudo dseditgroup -o edit -a t3test -t user com.apple.access_screensharing 2>/dev/null
sudo defaults write /Library/Preferences/com.apple.RemoteManagement RestoreMachineState -bool NO
sudo systemsetup -setremotelogin on 2>&1 | tail -1
sudo launchctl enable system/com.apple.screensharing
sudo /System/Library/CoreServices/RemoteManagement/ARDAgent.app/Contents/Resources/kickstart -activate -configure -allowAccessFor -allUsers -access -on -privs -all -restart -agent 2>&1 | tail -1
sleep 4
[ -f ~/.ssh/id_ed25519 ] || ssh-keygen -q -t ed25519 -N "" -f ~/.ssh/id_ed25519
sudo mkdir -p /Users/t3test/.ssh; sudo cp ~/.ssh/id_ed25519.pub /Users/t3test/.ssh/authorized_keys
sudo chown -R t3test:staff /Users/t3test; sudo chmod 700 /Users/t3test/.ssh; sudo chmod 600 /Users/t3test/.ssh/authorized_keys
IP=$(ipconfig getifaddr en0); echo ip $IP; ssh-keyscan -T 5 127.0.0.1 $IP >> ~/.ssh/known_hosts 2>/dev/null
ssh -o BatchMode=yes t3test@127.0.0.1 'echo "ssh as $(id -un)"; for k in DidSeeCloudSetup DidSeeSiriSetup DidSeePrivacy DidSeeAppearanceSetup DidSeeScreenTime DidSeeTouchIDSetup DidSeeAccessibility DidSeeApplePaySetup DidSeeActivationLock DidSeeTrueTone DidSeeTermsOfAddress DidSeeIntelligence DidSeeLockdownMode; do defaults write com.apple.SetupAssistant $k -bool true; done; v=$(sw_vers -productVersion); defaults write com.apple.SetupAssistant LastSeenCloudProductVersion "$v"; defaults write com.apple.SetupAssistant LastSeenBuddyBuildVersion "$(sw_vers -buildVersion)"; defaults write com.apple.SetupAssistant LastSeenDiagnosticsProductVersion "$v"; defaults write com.apple.SetupAssistant LastSeenSiriProductVersion "$v"; defaults write com.apple.SetupAssistant GestureMovieSeen none'

mkdir -p "$HOME/.config/t3nokvm"
(umask 077; printf '%s\n' "$PW" > "$HOME/.config/t3nokvm/ci.secret")
script -q /dev/null node dist/cli.js init --target ci --host $IP --user t3test --policy full-access --password-file "$HOME/.config/t3nokvm/ci.secret" | cat
nokvm() { node dist/cli.js "$@" --target ci; }
nokvm doctor
nokvm screenshot --out "$O/1-first.png"
state
nokvm unlock 2>&1 | tail -5
sleep 8
nokvm screenshot --out "$O/2-unlocked.png"
state
nokvm key --shortcut return; sleep 2
nokvm unlock 2>&1 | tail -5
sleep 25
nokvm screenshot --out "$O/3-later.png"
state
ssh t3test@127.0.0.1 'launchctl print gui/$(id -u) 2>&1 | head -4; open -a TextEdit; sleep 4'
nokvm screenshot --out "$O/4-textedit.png"
nokvm status | head -40
screencapture -x "$O/capture-after.png"
exit 0
