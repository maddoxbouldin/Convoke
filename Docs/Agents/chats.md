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
