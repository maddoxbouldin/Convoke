#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
xcrun swift build --package-path ConvokeKit --target ConvokeRemote
build=$(xcrun swift build --package-path ConvokeKit --show-bin-path)
set --
for target in ConvokeDomain ConvokeRemote ConvokeNetworking; do
  if [ -f "$build/$target.o" ]; then
    set -- "$@" "$build/$target.o"
  else
    set -- "$@" "$build/$target.build/"*.o
  fi
done
xcrun swiftc -swift-version 6 "$@" -I "$build/Modules" -I "$build" \
    App/Features/Chats/ChatSession.swift App/Features/Drafts/NewChatDraft.swift \
    App/Features/Workspaces/ManagementPolicy.swift App/Features/Outbox/PhoneOutbox.swift \
    Tests/Outbox/OutboxTests.swift -o "$build/OutboxTests"
"$build/OutboxTests"
