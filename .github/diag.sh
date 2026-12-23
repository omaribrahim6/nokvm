#!/usr/bin/env bash
# Throwaway: why do clicks and keys go missing on macOS 26? Usage: diag.sh <click|keys|automation|photos>
set -uo pipefail
sed -n '1,/^shot desktop/p' .github/desktop.sh > /tmp/lib.sh; set -- "$1"; . /tmp/lib.sh
now() { date '+%Y-%m-%d %H:%M:%S'; }
ask() { echo "$1" > /tmp/ask; mac "rm -f /tmp/perm.log; tccutil reset All dev.example.PermApp >/dev/null; open $A/PermApp.app; sleep 4"; }
say "load $(uptime)"
case "$1" in
click)
  T="$(now)"; ask camera; shot c0
  for i in 1 2 3; do nokvm click --x 452 --y 295 | grep details; sleep 2; shot "c$i"; echo "app saw: $(tr '\n' ' ' < /tmp/perm.log)"; done
  /usr/bin/log show --start "$T" --style compact --predicate 'process == "tccd" AND eventMessage CONTAINS "PermApp"' | cut -c1-420 | tail -30
  say "UserNotificationCenter"; /usr/bin/log show --info --start "$T" --style compact --predicate 'process == "UserNotificationCenter"' | cut -c1-300 | tail -40 ;;
automation|photos|calendar)
  T="$(now)"; ask "$1"; shot asked; echo "before the click: $(date +%T)"
  /usr/bin/log show --info --debug --start "$T" --style compact --predicate 'process == "tccd" AND (eventMessage CONTAINS "PermApp" OR eventMessage CONTAINS "AppleEvents")' | cut -c1-600 | tail -40
  [ "$1" = automation ] && y=359 || y=327
  date '+click at %T'; nokvm click --x 452 --y $y | grep details; sleep 2; shot answered; echo "app saw: $(tr '\n' ' ' < /tmp/perm.log)"
  say "all lines"; /usr/bin/log show --info --debug --start "$T" --style compact --predicate 'process == "tccd" AND (eventMessage CONTAINS "PermApp" OR eventMessage CONTAINS "AppleEvents" OR eventMessage CONTAINS "Prompt" OR eventMessage CONTAINS "authReason=2,")' | cut -c1-600 | tail -60 ;;
ready) mac 'touch /tmp/t.txt; open -a TextEdit /tmp/t.txt; sleep 6'; sleep 30; uptime; node .github/ready.mjs; uptime; shot typed ;;
vkeys) say "variants"; T="$(now)"; mac 'touch /tmp/t.txt; open -a TextEdit /tmp/t.txt; sleep 6'; uptime; node .github/variants.mjs keys; shot typed
  nokvm key --shortcut cmd+s >/dev/null; sleep 2; echo "file has: $(cat /tmp/t.txt)"; uptime
  /usr/bin/log show --info --debug --start "$T" --style compact --predicate '(process == "WindowServer" AND eventMessage CONTAINS "kCGSEventKey") OR (process == "ScreensharingAgent" AND eventMessage CONTAINS "iohidpostevent")' | grep -o '^.\{23\}\|kCGSEventKey[A-Za-z]*\|Set Value\|Unregister' | paste -sd' ' | sed 's/2026-/\n2026-/g' | cut -c1-80 | head -60 ;;
vclick) T="$(now)"; ask camera; uptime; node .github/variants.mjs click; shot clicked; uptime
  /usr/bin/log show --start "$T" --style compact --predicate 'process == "tccd" AND eventMessage CONTAINS "authReason=2,"' | cut -c1-200 ;;
keys)
  attempt() { say "keys: $1"; T="$(now)"; mac 'rm -f /tmp/t.txt; touch /tmp/t.txt; killall TextEdit 2>/dev/null; sleep 1; open -a TextEdit /tmp/t.txt; sleep 5'
    nokvm type --text hello 2>&1 | grep 'details\|rror'; sleep 2; nokvm key --shortcut cmd+s > /dev/null; sleep 2; shot "$1"; echo "file has: $(cat /tmp/t.txt)"
    /usr/bin/log show --info --debug --start "$T" --style compact --predicate '(process == "tccd" AND eventMessage CONTAINS[c] "screensharing") OR (process CONTAINS[c] "screensharing" AND eventMessage MATCHES[c] ".*(key|denied|permission|not allowed|tcc|post).*") OR (process == "WindowServer" AND eventMessage MATCHES[c] ".*(denied|not permitted|unauthorized|keyboard).*")' | cut -c1-380 | sort -k5 | uniq -f5 | head -50; }
  attempt before
  sudo sqlite3 "/Library/Application Support/com.apple.TCC/TCC.db" "select service,client,auth_value,auth_reason from access where client like '%creensharing%' or client like '%RemoteDesktop%'"
  ps -axo user,pid,command | grep -i 'screensharing\|ARDAgent' | grep -v grep
  for service in kTCCServiceAccessibility kTCCServiceListenEvent; do sudo sqlite3 "/Library/Application Support/com.apple.TCC/TCC.db" "INSERT OR REPLACE INTO access (service, client, client_type, auth_value, auth_reason, auth_version, indirect_object_identifier, flags) VALUES ('$service', 'com.apple.screensharing.agent', 0, 2, 4, 1, 'UNUSED', 0);"; done
  sudo pkill -f ScreensharingAgent; sleep 4
  attempt after-rows ;;
esac
exit 0
