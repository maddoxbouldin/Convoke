#!/bin/bash
set -euo pipefail
xcrun swift Scripts/AppIcon.swift
number=$((GITHUB_RUN_NUMBER + 2))
mkdir -p dist Payload
build() {
  xcodebuild -quiet -project Convoke.xcodeproj -scheme Convoke -configuration Release \
    -destination "$1" -derivedDataPath "$RUNNER_TEMP/$2" CURRENT_PROJECT_VERSION="$number" \
    ASSETCATALOG_COMPILER_APPICON_NAME=AppIcon CODE_SIGNING_ALLOWED=NO ARCHS=arm64 build
  app="$RUNNER_TEMP/$2/Build/Products/Release-$2/Convoke.app"
  test -s "$app/Assets.car"
  plutil -lint "$app/Info.plist"
  widget="$app/PlugIns/ConvokeActivity.appex"
  plutil -lint "$widget/Info.plist"
  test "$(plutil -extract NSSupportsLiveActivities raw "$app/Info.plist")" = true
  test "$(plutil -extract CFBundleIdentifier raw "$widget/Info.plist")" = "$(plutil -extract CFBundleIdentifier raw "$app/Info.plist").activity"
  xcrun lipo "$widget/ConvokeActivity" -verify_arch arm64
  xcrun lipo "$app/Convoke" -verify_arch arm64
  xcrun vtool -show-build "$app/Convoke" | grep -E "platform +$3$"
}
build generic/platform=iOS iphoneos IOS
version=$(plutil -extract CFBundleShortVersionString raw "$app/Info.plist")
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
version="$version-$number"
echo "version=$version" >> "$GITHUB_OUTPUT"
ditto "$app" Payload/Convoke.app
ditto -c -k --keepParent Payload "dist/Convoke-$version-iOS-unsigned.ipa"
build 'generic/platform=iOS Simulator' iphonesimulator IOSSIMULATOR
codesign --force --deep --sign - "$app"
codesign --verify --deep --strict "$app"
ditto -c -k --keepParent "$app" "dist/Convoke-$version-Simulator-arm64.zip"
for archive in dist/*; do unzip -tq "$archive"; done
