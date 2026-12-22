# Native chat integration

The app now opens into SwiftUI chats. The drawer reads the paired desktop directory and stores only pin IDs per computer. ChatSession drains its current read before granting the bridge to model, access or subagent controls. Queue or steer is a local preference. The desktop authorizes changes and the iPhone does not resubmit uncertain sends.

A compatible desktop may advertise serviceTiers and defaultServiceTier in its catalog. Selected serviceTier travels with the model on create or change. An empty tier clears a previous override for a capable desktop. Older catalogs receive no tier key. The checked model scope also applies to reasoning and speed when a draft is sent. Speed requires the desktop companion change.

Windows checks include the v1 loopback fixture using synthetic messages against the local desktop branch with a longer timeout. The macOS workflow runs Swift tests, pairing checks and unsigned builds for device and simulator. Physical checks still needed include swiping within code blocks, large text, keyboard dismissal, library imports, on-device dictation, and switching computers during slow requests.

## Mobile review, 0.3.1

- The conversation drawer searches titles and known project names, including across words. Retry keeps the last successful directory visible. Workspace opens the selected conversation and has a separate management button. The Active filter includes chats waiting for input.
- The phone remembers one opaque chat ID per saved desktop. A new connection checks it against the shared directory. Forgetting a computer clears the ID. New chat drafts and attachments remain in memory for this connection. Search inside a chat reads only the loaded messages and keeps no index on disk.
- Camera and library attachments use the desktop inline limit. Check camera permission denial, photo preview removal, dictation cancellation, large text, VoiceOver focus and pinch or horizontal gestures in code blocks on a phone.
- On a Mac, run `bash Scripts/review-ios.sh` with RUNNER_TEMP set to a scratch directory. This uses an isolated simulator fixture. The `[ui-check]` CI marker requests screenshots only. `[ui-snapshots]` includes screenshots alongside the normal preview build. The fixture has no credentials or external transport and is excluded from device builds.

The first simulator review exposed a tab bar covering the composer when the keyboard was hidden. The composer now occupies its own vertical space. Check both microphone hit targets against the Workspace tab in the simulator. During a new-chat write, hold the operation state with the draft and require explicit review on uncertain delivery. Leaving the composer after finishing dictation keeps words already recognized. Closing the drawer restores VoiceOver focus to the menu or to the selected title.

## Interaction checks

The simulator review runs four UI tests on an isolated desktop before taking captures. These cover the Photos and Files menu, opening and closing the drawer, reaching both composer microphone buttons above the tab bar, and navigating from Workspace to a chat and a search result. Test failures fail the review job while keeping the screenshots available for diagnosis.

The jump control shares the row above the composer with side chats so it cannot cover code or message actions. Search is grouped with the Workspace heading. A labeled New chat action shows the purpose of each shared project row.
