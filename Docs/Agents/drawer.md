# Native conversation drawer

The paired desktop shell owns the drawer’s presentation, the selected conversation and the New and Settings destinations. The drawer observes the foreground conversation directory and refreshes it through ChatSession. Selecting an existing chat reads its transcript without sending a desktop focus action.

The directory shows every chat shared by the paired computer. Search filters chat titles and verified project names. Chats without project membership appear under Chats. Projects can expand and collapse. Current DesktopV1 summaries omit project membership, so those chats appear in the ungrouped list. Draft project choices alone do not establish membership.

Long-press a chat or project to pin it. Pins save only opaque identifiers, scoped to the saved device ID on the phone. The desktop directory provides no pinned metadata. The chat header can use the same pin action as the drawer.

The drawer reveals from the leading edge, tracks horizontal swipes and dismisses by a reverse swipe, tapping outside or the accessibility escape action. Vertical conversation scrolling remains available through a simultaneous gesture. Drawer buttons use the native New and Settings destinations.

Windows validation and integration notes are recorded by the integration lead. Verify gesture arbitration, keyboard focus, VoiceOver and Dynamic Type on the iOS simulator or a device.

## New-chat attachment transport

NewChatAttachmentService uses the same workspace and model checks as text-only creation. It sends one inline file up to 1 MiB in the desktop create request and shares filename validation with existing-chat sends. The operation journal keeps the original intent fenced if the creation response is uncertain.

The focused networking tests cover the maximum file body, explicit null project, invalid input and an ambiguous creation response. Windows syntax and whitespace checks are available locally. Running the Swift tests requires the Mac toolchain.
