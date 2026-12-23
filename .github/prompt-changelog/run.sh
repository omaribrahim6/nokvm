#!/usr/bin/env bash
# Records how this macOS version asks for permissions, and fails when that changed since the
# baseline in docs/prompts. Runs on a throwaway GitHub Mac.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
APP="/Users/Shared/Prompt Sample.app"
BASELINE="$HERE/../../docs/prompts/macos-$(sw_vers -productVersion | cut -d. -f1).json"

mkdir -p "$APP/Contents/MacOS"
swiftc -o "$APP/Contents/MacOS/Sample" "$HERE/sample.swift"
plutil -create xml1 "$APP/Contents/Info.plist"
set_key() { plutil -insert "$1" -string "$2" "$APP/Contents/Info.plist"; }
set_key CFBundleIdentifier dev.t3nokvm.prompt-sample
set_key CFBundleName "Prompt Sample"
set_key CFBundleExecutable Sample
set_key CFBundlePackageType APPL
for key in NSContactsUsageDescription NSMicrophoneUsageDescription NSCameraUsageDescription \
  NSPhotoLibraryUsageDescription NSCalendarsFullAccessUsageDescription \
  NSRemindersFullAccessUsageDescription NSAppleEventsUsageDescription; do
  set_key "$key" "Sample"
done
codesign --sign - --force "$APP"

"$HERE/../../scripts/setup-ci-desktop.sh"
node "$HERE/../../dist/cli.js" test-permissions --app "$APP" --wait 25 --out prompt-report --target ci \
  $([ -f "$BASELINE" ] && echo --baseline "$BASELINE") | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
