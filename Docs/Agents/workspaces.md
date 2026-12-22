# Workspace and agent views

The Workspace tab supports title search across shared chats and keeps chat creation scoped to desktop-granted workspaces. Creation still offers the shared project list, an optional lead model, and a first message. The appearance follows the app’s light and dark Convoke palette, with larger tap targets and scalable text.

Manage Chat surfaces the lead, workers, queue, and current computer access. Chat actions include rename and desktop focus where granted. Workers have a separate transcript and a composer positioned above the bottom safe area when the selected worker can receive messages. Queue editing and removal stay bound to the current item version. Run access changes retain the exact-run confirmation and recheck.

The existing DesktopManagement methods, permission checks, polling cadence, pause behavior, and expiry handling remain in place. The screens use the app’s shared ConvokeStyle and existing app target. No project or package changes are required for these views.

## Validation

- The pinned desktop v1 contract passed against the synthetic loopback fixture. The pinned desktop suite reported 80 passing tests and one Windows failure in the existing signed-artifact test, which reported “An attachment changed on disk.”
- Whitespace and operation-surface checks passed for the Workspace and Agents paths.
- The Windows workspace has no Swift or Xcode toolchain. Build and interactive checks for iOS, including Dynamic Type, VoiceOver, keyboard layout, search, and permission revocation during editing, remain pending.
