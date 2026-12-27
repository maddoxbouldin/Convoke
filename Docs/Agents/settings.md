# Settings and QR pairing

## Draft protection in Devices

When the connected chat shell reports drafts or unconfirmed sends, Devices warns before switching computers, opening a new read-only session, pairing, disconnecting, forgetting the current computer or enabling controls. Cancel keeps the existing session. Only a successful session change clears drafts. Expiry and revocation still end access immediately.

The connected shell must supply the combined draft flag from ChatSession and NewChatDraft. The disconnected screen defaults to false. Both edited Swift files passed tree-sitter parsing and Git whitespace checks on Windows. Xcode type checking and simulator checks for cancellation, failed connections and successful switches remain pending.

## Pairing history

- Reviewed the v1 contract, SwiftUI root, transport and desktop Remote Control settings at 0ae7075. Both QR and manual entry use the existing DesktopInvite parser. The desktop owns listener startup, relay and revocation. One active session, no persistent credentials, opt-in Debug HTTPS actions only. Lead owns navigation and camera purpose string. No tests yet. Next implement and verify consent, errors, scanner and reconnection.
- Native VisionKit scanner implemented. Camera permission requested only on opening the scanner, with manual fallback. iOS 17 simulator Swift 6 type-check passed using Xcode beta. Hardware QR capture untested. Next verify session consent and errors.
