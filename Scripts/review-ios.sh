#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
export RUNNER_TEMP="${RUNNER_TEMP:-${TMPDIR:-/tmp}/convoke-review}"
if [[ -d /Applications/Xcode_26.3.app ]]; then
  export DEVELOPER_DIR=/Applications/Xcode_26.3.app/Contents/Developer
fi
xcodebuild -version
device=$(xcrun simctl list devices available -j | python3 -c '
import json,sys
devices = json.load(sys.stdin)["devices"]
phones = [d for rt in sorted(devices, reverse=True) if "iOS-" in rt for d in devices[rt] if d["name"].startswith("iPhone")]
print(next((d["udid"] for d in phones if d["name"] in ("iPhone 16e","iPhone 16","iPhone 17")), phones[0]["udid"]))')
mkdir -p screenshots
xcrun simctl boot "$device" || xcrun simctl bootstatus "$device"
trap 'xcrun simctl shutdown "$device" || true' EXIT
xcodebuild -quiet -project Convoke.xcodeproj -scheme Convoke -configuration Debug \
  -destination "platform=iOS Simulator,id=$device" -derivedDataPath "$RUNNER_TEMP/visual" \
  ONLY_ACTIVE_ARCH=YES build
app="$RUNNER_TEMP/visual/Build/Products/Debug-iphonesimulator/Convoke.app"
bundle=$(plutil -extract CFBundleIdentifier raw "$app/Info.plist")
xcrun simctl bootstatus "$device" -b
# Keep the screenshots available for diagnosis even if an interaction fails.
interaction_status=0
xcodebuild -project Convoke.xcodeproj -scheme Convoke -configuration Debug \
  -destination "platform=iOS Simulator,id=$device" -derivedDataPath "$RUNNER_TEMP/visual" \
  -parallel-testing-enabled NO ONLY_ACTIVE_ARCH=YES \
  -only-testing:ConvokeUITests/PrototypeTests/testAttachmentSources \
  -only-testing:ConvokeUITests/PrototypeTests/testInboxShowsWorkerRequestAndOpensItsChat \
  -only-testing:ConvokeUITests/PrototypeTests/testActivityAndFileReviewFromChat \
  -only-testing:ConvokeUITests/PrototypeTests/testComposersStayAboveTabs \
  -only-testing:ConvokeUITests/PrototypeTests/testDrawerCanOpenAndDismiss \
  -only-testing:ConvokeUITests/PrototypeTests/testSingleTapExpandsComposerAndModelOptionsStayInline \
  -only-testing:ConvokeUITests/PrototypeTests/testRunningChatShowsCommandBetweenUpdates \
  -only-testing:ConvokeUITests/PrototypeTests/testImageViewerOffersDownloadCopyAndSystemShare \
  -only-testing:ConvokeUITests/PrototypeTests/testWideTableScrollDoesNotOpenDrawer \
  -only-testing:ConvokeUITests/PrototypeTests/testWorkspaceOpensTranscriptAndSearchesMessages \
  test >"$RUNNER_TEMP/convoke-ui.log" 2>&1 || interaction_status=$?
grep -E "Test [Cc]ase|Executed [0-9]+ tests|error:|TEST (SUCCEEDED|FAILED)" "$RUNNER_TEMP/convoke-ui.log" | cut -c1-500 || true
if [[ $interaction_status == 0 ]] && ! grep -q "Executed 10 tests, with 0 failures" "$RUNNER_TEMP/convoke-ui.log"; then
  echo "Expected ten simulator interaction tests to pass."
  interaction_status=1
fi
xcrun simctl bootstatus "$device" -b
xcrun simctl install "$device" "$app"
for scene in home chat compose drawer light workspace inbox running table image; do
  mode=dark
  screen="$scene"
  if [[ "$scene" == light ]]; then mode=light; screen=chat; fi
  xcrun simctl ui "$device" appearance "$mode"
  SIMCTL_CHILD_CONVOKE_LAYOUT="$screen" xcrun simctl launch --terminate-running-process "$device" "$bundle"
  sleep 7
  xcrun simctl io "$device" screenshot "screenshots/$scene.png"
done
exit "$interaction_status"
