#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
xcrun swift build --package-path ConvokeKit --target ConvokeRemote -j 2
build=$(xcrun swift build --package-path ConvokeKit --show-bin-path)
for config in Debug Release; do
    set --
    if [ "$config" = Debug ]; then set -- -D DEBUG; fi
    # SwiftPM may emit per-source objects or a single object per module.
    for module in ConvokeDomain ConvokeNetworking ConvokeRemote; do
        if [ -f "$build/$module.o" ]; then
            set -- "$@" "$build/$module.o"
        else
            set -- "$@" "$build/$module.build/"*.o
        fi
    done
    xcrun swiftc -swift-version 6 "$@" -I "$build/Modules" -I "$build" \
        App/Features/Pairing/PairingFlow.swift Tests/Pairing/PairingFlowTests.swift \
        -o "$build/PairingFlowTests"
    echo "$config consent policy"
    "$build/PairingFlowTests"
done
