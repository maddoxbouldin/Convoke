# Chats • ui/chats

## Contract review

- Read the required project docs, desktop v1 contract, client, mock and bridge at 3e3cb19. The bridge handles one operation at a time. Session capabilities supply opt-in, and each chat must also permit its own operation.
- Confirmed the assigned worktree was clean and Xcode 27 beta is available. No simulator runtime is installed. No product questions.
- Next implement serialized foreground polling, exact confirmations and in-memory send tracking. Opt-in bridge and pairing controls are separate integration dependencies. Use synthetic data for host checks and unsigned builds.

## Operation state

- Added a main-actor session that serializes reads and writes, rechecks scoped capabilities and exact targets, and retains interrupted send IDs in memory. Live reads run only in the foreground. All action results trigger reconciliation.
- Xcode beta Swift 6 type-check passed against the package products. ConvokeKit passed 15 tests. No changes to domain or bridge.
- Next wire the existing chat view, then exercise cancellation and late responses with a host-side synthetic client. No new questions.

## Controls and regression checks

- Kept the SampleChats initializer, sample interactions and project grouping. Desktop actions use confirmation dialogs. Changed targets close open prompts, and the composer stays blocked when delivery is uncertain until the user starts a new message. Acceptance does not imply completion.
- Unsigned generic iOS simulator Debug build passed. Six temporary host checks compiled the actual ChatSession with the package mock and a synthetic client. Passed sample actions, UTF-16 limits, double taps, read-only suppression, exact run and approval checks, preflight withdrawal, five-second reconciliation, lost send reply across navigation, explicit new intent, cancellation during read and send, mismatched detail and session expiry.
- The host checks ran from standard input, outside the shared test target. No simulator runtime for taps, VoiceOver or actual scene transitions. Live pairing and provider execution require integrated device QA. Next run the pinned repository gate.

## Verification

- Scripts/check.sh passed against pinned desktop 0ae7075 using Xcode 27 beta. All 81 desktop tests, the loopback contract, 3 root and 15 ConvokeKit tests, unsigned Debug simulator and unsigned Release device builds passed.
- No credentials, desktop changes, dependencies or shared files added. No product questions. Integration must supply the opted-in bridge and pairing flow. Device verification remains open as described above.

## Remote controls • ui/chat-controls

- Started a clean worktree branch at f9648bb. Read the project rules, status, decisions, architecture and audited v1 API and schemas. Adopted the lead's shared management and atomic snapshot types through 3c28ccc.
- Coordinated the split with Desktop controls and Agent/workspace management. Chats owns lead actions, answer and steering, progress, transient reconnects and navigation to their ChatManagementView. The bridge owns transport and grant checks. No persistence or changes to pairing policy.
- Next add stale-target and draft checks, then test with synthetic services and the pinned desktop. Awaiting integration of the management view and bridge. No product decision needed.

### State and native controls

- Added exact question answers and steering alongside existing sends, stops and approval decisions. Active desktop reads use one snapshot with scoped capabilities. Running chats poll every two seconds, other reads every five seconds. Transient failures remove actions and retry reads after seven seconds, backing off to 28 seconds. No write is retried.
- Drafts stay in memory per chat and answers stay separate and scoped to question content and IDs. Definitive rejections preserve the draft. Unconfirmed sends remain fenced until the user explicitly starts a fresh message. Closing the pairing discards state.
- Swift 6 host session type-check and Xcode beta iOS 17 simulator type-check passed. Next add scoped file export, exercise synthetic failures and navigation, then validate with management view integration. No open product questions.

## Native chat refresh

- Added searchable project groups with desktop recency, status and delivery indicators. Chat selection stays local. The conversation shows right-aligned user messages, flowing assistant responses with inline formatting and fenced code, and explicit cards for desktop questions, approvals and uncertain sends. New output follows when the reader is near the end. Jump to latest returns to incoming activity from older messages.
- The multiline composer stages one existing inline file, shows the selected file before the existing send review and retains it with the draft on definitive rejection. Accepted files clear with the corresponding draft. Queue and steer use the existing send operations and current eligibility. Chat details and queue shortcuts use the existing management route for workers, model, access and queue actions. Polling, exact-target confirmation, attachment limits and signed export are still enforced by the existing session and bridge.
- Parsed all seven Chats Swift sources with tree-sitter-swift on Windows. Checked light and dark theme contrast for transcript, status, question and send controls. Measured pairs ranged from 5.55:1 to 15.22:1. Xcode, Simulator and an iPhone were unavailable, so compilation, rendered previews and VoiceOver taps remain unverified for this refresh.
- All six focused desktop tests passed for scoped approvals and questions, authorized sends, follow-up modes, queue changes and worker messages. The full desktop remote-control suite passed 37 of 40 tests on Windows with Node 22.14.0. The three failures were in desktop attachment streaming, upload and signed-artifact tests, including a file identity error in `src/attachments.js`. The desktop checkout was left untouched.

- iOS 0.2.0 build 9 integrates the native attachment draft, image viewer, reply controls and recorded patches into the Devices and queue-based UI. Debug and Release pairing checks, 27 networking tests, three root tests, 43 kit tests including the loopback desktop patch and caption tests, and the seven simulator cases passed across runs after correcting the keyboard anchor. Signed device build installed. Live camera capture, public relay and TestFlight were not exercised.

- iOS 0.3.1 build 10 merges caa37ed and keeps staged image paste in both composers, native dictation, rich replies and recorded line diffs. All 12 simulator UI cases passed. With desktop PR #2 at dcb78c7, 43 kit, 30 networking, 3 core and 114 desktop tests passed, plus the loopback contract and Debug/Release pairing checks. Scripts/check.sh passed on pinned 0ae7075. The signed build installed and launched on iPhone. Physical camera, saving to Photos and a fresh off-network phone link remain unverified.
