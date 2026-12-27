#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
xcrun swift build --package-path ConvokeKit --target ConvokeDomain
build=$(xcrun swift build --package-path ConvokeKit --show-bin-path)
if [ -f "$build/ConvokeDomain.o" ]; then
    set -- "$build/ConvokeDomain.o"
else
    set -- "$build/ConvokeDomain.build/"*.o
fi
xcrun swiftc -swift-version 6 "$@" -I "$build/Modules" -I "$build" \
    AgentActivityShared/AgentActivityAttributes.swift App/Features/LiveActivity/AgentRoster.swift \
    Tests/LiveActivity/AgentRosterTests.swift -o "$build/AgentRosterTests"
"$build/AgentRosterTests"
