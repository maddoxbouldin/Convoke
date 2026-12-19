#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
desktop=${1:?Provide the local desktop checkout path}
node=${NODE:-node}
pin=0ae7075eb33b210cbfcdb31baeace3b8fb221c29
if [ "$(git -C "$desktop" rev-parse HEAD)" != "$pin" ]; then
    echo "Desktop revision differs from the reviewed contract" >&2
    exit 1
fi
git -C "$desktop" diff --quiet HEAD -- src package-lock.json
"$node" --test "$desktop/src/remote-control.test.js" "$desktop/src/quick-tunnel.test.js" \
    "$desktop/src/question-notifications.test.js" "$desktop/src/orchestration/orchestration.test.js"
"$node" Contracts/v1/verify.cjs "$desktop"
xcrun swift test
CONVOKE_NODE="$(command -v "$node")" CONVOKE_DESKTOP_SERVER="$(cd "$desktop" && pwd)/src/remote-control.js" \
    xcrun swift test --package-path ConvokeKit
for configuration in Debug Release; do
    destination='generic/platform=iOS Simulator'
    if [ "$configuration" = Release ]; then destination='generic/platform=iOS'; fi
    xcodebuild -quiet -project Convoke.xcodeproj -scheme Convoke -configuration "$configuration" \
        -destination "$destination" -derivedDataPath DerivedData CODE_SIGNING_ALLOWED=NO build
    echo "$configuration $destination passed"
done
