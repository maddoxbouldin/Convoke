#!/bin/bash
set -euo pipefail
: "${IOS_TEAM_ID:?}" "${IOS_BUNDLE_ID:?}" "${ASC_KEY_ID:?}" "${ASC_ISSUER_ID:?}" "${ASC_PRIVATE_KEY:?}"
[[ "$IOS_TEAM_ID" =~ ^[A-Z0-9]+$ && "$IOS_BUNDLE_ID" =~ ^[A-Za-z0-9.-]+$ ]]
umask 077
tmp=$(mktemp -d)
trap 'rm -f "$tmp/key.p8"' EXIT
printf '%s\n' "$ASC_PRIVATE_KEY" > "$tmp/key.p8"
unset ASC_PRIVATE_KEY
auth=(-allowProvisioningUpdates -authenticationKeyPath "$tmp/key.p8" -authenticationKeyID "$ASC_KEY_ID" -authenticationKeyIssuerID "$ASC_ISSUER_ID")
xcrun swift Scripts/AppIcon.swift
xcodebuild -quiet archive -project Convoke.xcodeproj -scheme Convoke -configuration Release \
  -destination generic/platform=iOS -archivePath "$tmp/Convoke.xcarchive" "${auth[@]}" \
  CURRENT_PROJECT_VERSION="$((GITHUB_RUN_NUMBER + 2))" DEVELOPMENT_TEAM="$IOS_TEAM_ID" \
  CONVOKE_PUSH_ENTITLEMENTS=Config/ConvokePush.entitlements \
  CONVOKE_BUNDLE_ID="$IOS_BUNDLE_ID" ASSETCATALOG_COMPILER_APPICON_NAME=AppIcon
cat > "$tmp/export.plist" <<EOF
<plist version="1.0"><dict>
<key>method</key><string>app-store-connect</string>
<key>destination</key><string>upload</string>
<key>teamID</key><string>$IOS_TEAM_ID</string>
<key>signingStyle</key><string>automatic</string>
<key>manageAppVersionAndBuildNumber</key><false/>
</dict></plist>
EOF
xcodebuild -exportArchive -archivePath "$tmp/Convoke.xcarchive" -exportOptionsPlist "$tmp/export.plist" \
  -exportPath "$tmp/export" "${auth[@]}"
