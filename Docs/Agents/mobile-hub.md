# Convoke iOS and T3 Code comparison

This records the original comparison. See [the follow-up work](workbench.md) for terminal, Git, offline delivery and Live Activity updates in build 20.

The comparison uses the six iPhone references, [T3 Code’s listing](https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824) and Apple’s additional iPad screenshots of the [inbox](https://is1-ssl.mzstatic.com/image/thumb/PurpleSource221/v4/c8/83/05/c88305ba-dc43-e1ae-3d50-7f5556e0b5b9/threads.png/700x700bb.jpg), [computers](https://is1-ssl.mzstatic.com/image/thumb/PurpleSource211/v4/8f/8e/a4/8f8ea400-79a4-81c3-8694-ba8658caf1ed/environments.png/700x700bb.jpg), [terminal](https://is1-ssl.mzstatic.com/image/thumb/PurpleSource221/v4/7c/bf/2c/7cbf2ced-67e0-7c37-b2c1-5fef4f50c969/terminal.png/700x700bb.jpg) and [review screen](https://is1-ssl.mzstatic.com/image/thumb/PurpleSource221/v4/ef/7f/e2/ef7fe209-9f1c-46bf-1228-c15844ce5bf7/review.png/700x700bb.jpg).

| Area | Convoke before this pass | Added here | Remaining differences |
| --- | --- | --- | --- |
| Inbox | Separate directories per computer | Shared Inbox with status and computer filters, search, snooze, draft indicators and attention badge | The directory omits branch, provider and per-chat project metadata. The iPad layout still uses tabs. |
| Connections | Saved private links, temporary internet access, LAN, monitor selection | Grouped device list, per-device inclusion, explicit read-only or interactive handoff, draft warnings | No hosted relay or GitHub routing between machines |
| Status | Active lead only in several lists | Worker-aware status, approval and question handling, Lock Screen and Dynamic Island, names hidden by default | Each row represents one chat. The desktop reports a general wait until a fresh chat read can confirm an approval. No push relay for suspended iPhones. |
| Chat | Native messages, voice input, images, model and access settings, steering, queue and agent views | Slash shortcuts and multiple session drafts with separate project, model and attachment selections | No automatic offline replay, share extension or persistent outbox |
| Commands | In-thread events | Searchable read-only receipts with states, file details and exit codes | No PTY, shell text, stdout, interactive input or port forwarding |
| Files and Git | Message attachments | File activity, signed file preview and export, unified diffs with change counts and local review checks | No repository tree, live worktree diff, branches, PR approvals, merging or Git writes |

## Design and access

The design follows Apple’s guidance on [tab bars](https://developer.apple.com/design/human-interface-guidelines/tab-bars), [Live Activities](https://developer.apple.com/design/human-interface-guidelines/live-activities) and [accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility). Status has a text label and symbol as well as color. The activity links to the Inbox without embedding a desktop address, conversation identifier or credential. Opening that link never enables controls.

The Inbox uses authenticated directories, scopes chat IDs to computers, and repeats the membership check before opening a chat on another device. The open desktop’s raw run status still determines actions. A status from a worker cannot authorize a lead action. Additional saved computers use bounded, read-only foreground probes. Hiding a device removes it from the combined status. An unavailable computer cannot contribute a fresh row. Review uses only material the desktop already shares. A reported filename never becomes a request for an arbitrary path.

## Verification

The integrated branch uses iOS base `28c433d`. With Node 24.22.1 all 81 tests passed against the pinned desktop `0ae7075`, including the signed attachment test that failed during earlier Node 22 checks. The v1 loopback contract passed. Earlier specialist notes record the intermediate results.

Swift 6.2.3 parsed all iOS sources. A temporary Windows SwiftPM harness passed 44 tests, including three additional draft tests. It used substitutes for Apple-only services and tested the Swift logic separately from SwiftUI. The standalone Live Activity roster tests passed, including overlapping IDs, independent expiry, masked titles and bounded payloads. Two additional simulator interactions and an Inbox screenshot were added to the review script.

Xcode, Simulator and device signing are unavailable on this Windows machine. Native validation still needs Debug and Release builds, the simulator review, and an iPhone check of Live Activity visibility, dismissal, stale state, opening Inbox, backgrounding, VoiceOver and large text. The signer must preserve the extension. No desktop changes or publication were made.
