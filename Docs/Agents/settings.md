# Settings and QR pairing

- Reviewed the v1 contract, SwiftUI root, transport and desktop Remote Control settings at 0ae7075. Both QR and manual entry use the existing DesktopInvite parser. The desktop owns listener startup, relay and revocation. One active session, no persistent credentials, opt-in Debug HTTPS actions only. Lead owns navigation and camera purpose string. No tests yet. Next implement and verify consent, errors, scanner and reconnection.
- Native VisionKit scanner implemented. Camera permission requested only on opening the scanner, with manual fallback. iOS 17 simulator Swift 6 type-check passed using Xcode beta. Hardware QR capture untested. Next verify session consent and errors.
