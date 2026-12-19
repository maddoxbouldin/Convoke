#!/bin/sh
set -eu
[ "${CONVOKE_TEST_RELAY:-}" = 1 ] || { echo "Set CONVOKE_TEST_RELAY=1 to open a temporary synthetic workspace relay." >&2; exit 2; }
mode=${2:?Specify lan or internet}
case "$mode" in lan|internet) ;; *) exit 2 ;; esac
desktop=$(cd "${1:?Supply the path of the trusted desktop checkout}" && pwd)
cd "$(dirname "$0")/../.."
xcrun swift build --package-path ConvokeKit --target ConvokeRemote -j 2
build=$(xcrun swift build --package-path ConvokeKit --show-bin-path)
xcrun swiftc -swift-version 6 -I "$build" \
    "$build/ConvokeDomain.o" "$build/ConvokeNetworking.o" "$build/ConvokeRemote.o" \
    App/Features/Pairing/PairingFlow.swift Tests/Pairing/Relay.swift -o "$build/RelayCheck"
export NODE_PATH="$desktop/node_modules${NODE_PATH:+:$NODE_PATH}"
"${NODE:-node}" Tests/Pairing/relay.cjs "$desktop" "$build/RelayCheck" "$mode"
