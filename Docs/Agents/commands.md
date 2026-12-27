# Command activity on iPhone

Present ChatCommandsView(session:chatID:) as its own sheet while the normal chat refresh remains active. The current transcript provides the assistant history and the pending lead turn. The view filters locally by file details, status and exit code. It follows new entries at the top and offers a jump back after scrolling. Disconnecting or changing chats removes the reports.

The reviewed desktop serializer in src/phone-activity.js intentionally omits command text and terminal output. It shares bounded events containing timestamps, status, exit code and sanitized file details. Only these details appear in copied reports. There is no shell input, extra network request or local history store. Earlier entries may fall outside the desktop event window.

## Validation

The pinned v1 loopback contract, Windows tree-sitter Swift parsing, synthetic JSON validation and git diff --check passed. Scripts/check.sh passed 80 of 81 pinned desktop tests. Its signed attachment fixture failed with “An attachment changed on disk.” Xcode and Swift are unavailable on this Windows host. Run the added ReplyTimelineTests cases on macOS and check live refresh, search, copy, jump to latest, Dynamic Type, VoiceOver and session expiry on iOS.
