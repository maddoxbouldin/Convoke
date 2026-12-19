#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
xcrun swift build --package-path ConvokeKit --target ConvokeRemote -j 2
build=$(xcrun swift build --package-path ConvokeKit --show-bin-path)
for config in Debug Release; do
    set --
    if [ "$config" = Debug ]; then set -- -D DEBUG; fi
    xcrun swiftc -swift-version 6 "$@" -I "$build" \
        "$build/ConvokeDomain.o" "$build/ConvokeNetworking.o" "$build/ConvokeRemote.o" \
        App/Features/Pairing/PairingFlow.swift Tests/Pairing/PairingFlowTests.swift \
        -o "$build/PairingFlowTests"
    echo "$config consent policy"
    "$build/PairingFlowTests"
done
