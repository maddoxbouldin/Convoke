# Devices design review

On the first visit, the guide points to Remote Control on the computer and puts QR scanning and link entry together. Returning users can open Inbox from Devices before choosing a saved computer. During a session the active computer appears once, with saved-device management, access level and browser tools in the same group. Other computers retain their own status and controls.

The layout uses [Apple’s list guidance](https://developer.apple.com/design/human-interface-guidelines/lists-and-tables), [accessibility guidance](https://developer.apple.com/design/human-interface-guidelines/accessibility) and [SwiftUI ViewThatFits](https://developer.apple.com/documentation/swiftui/viewthatfits). Symbols accompany status text. Adjacent actions stack when space runs out. Device names and hostnames are privacy-sensitive.

## Integration and validation

- Requires the lead’s InboxBrowser(hub:) view. DeviceHub and the permission model are unchanged.
- Both edited Swift files parsed with tree-sitter-swift. Pairing test labels and device menu actions were checked in source. Git diff whitespace checks passed.
- The v1 loopback verifier passed against 0ae7075. Scripts/check.sh stopped at 80 of 81 desktop tests passing on Windows. The pinned signed-file streaming test reported an attachment identity mismatch in attachments.js before any iOS checks.
- Xcode and Simulator are unavailable here. Check small screens, largest Dynamic Type sizes, VoiceOver, link replacement, active-session read-only switching, and access to Inbox with saved devices in Simulator.
