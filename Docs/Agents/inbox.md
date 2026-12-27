# Agent inbox

The Inbox receives scoped chat summaries and direct navigation callbacks from the host. It has no network access or write controls. A desktop sidebar request for input takes priority over a completed or active lead run. Only an explicit approval hint gives the approval label. Ambiguous sends remain marked for delivery review. The host supplies draft and provider hints when available. Project names require verified membership.

Search spans titles, projects, computers, providers and status. Filters expand matching groups. Swipe to snooze for one hour or restore a chat. Long press for tomorrow morning or a week. Snoozes are local to this iPhone and store only device and chat IDs with deadlines. Integration should call `InboxSnoozes.forget` when removing a computer. Snoozing sends no desktop command or notification.

## Validation

- Parsed both views, the domain model and tests with tree-sitter Swift. Checked staged paths and whitespace.
- Desktop v1 loopback verification passed against pinned 0ae7075. Scripts/check.sh stopped at 80 of 81 passing desktop tests on Windows. The signed phone file streaming test failed in attachments.js with “An attachment changed on disk.”
- Swift and Xcode are unavailable here. Run the five InboxTests in ConvokeKit on Mac, then verify the host navigation, swipe and context menu, Dynamic Type and VoiceOver in the simulator. Include two computers sharing a chat ID, forget one and confirm only its snoozes disappear.
