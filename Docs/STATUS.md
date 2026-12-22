# iPhone 0.3.1

The phone now keeps new chat drafts during tab switches, restores shared chats on saved computers and supports in-chat search. The composer adds camera capture and photo previews. See the [phone guide](../README.md) and [review notes](Agents/native-chat.md).

---

# iPhone 0.3.0

The connected view opens native chats with a swipe drawer and a compact composer. See [integration checks](Agents/native-chat.md) and the [phone guide](../README.md). The 0.2.0 notes below are historical.

---

# iPhone 0.2.0 development

Devices now replaces the Settings landing screen. Multiple private computers can be saved and checked in the foreground. Remote uses the paired computer’s own web client after explicit HTTPS consent, alongside native Chats and Workspace. See [integration notes](Agents/tech.md).

Windows verification covers the current desktop remote handler and syntax parsing of changed Swift files. The earlier beta results below apply only to the old build. Xcode compilation, iOS simulator and physical-device checks for 0.2.0 are outstanding.

---

# iPhone beta 0.1.0 (2)

The app is prepared for direct development installation from Xcode on iOS 17 or newer. Automatic signing is enabled. Select your development team locally. The device binary tested here is unsigned. See [iPhone installation](../README.md#run-on-your-iphone). No TestFlight upload.


## Session behavior

The app opens Settings until a desktop connects. Disconnect and expiry return to pairing. Settings supports QR scanning or manual invitation review. The desktop starts sharing before displaying a QR code. Internet sharing uses a Cloudflare Quick Tunnel. LAN remains read-only. HTTPS actions in Debug and Release require per-session opt-in and current desktop permission. See [decisions](DECISIONS.md).

Chats handles shared conversations, questions, steering, approvals and exact-run stop. Workspace handles scoped creation, desktop focus, renaming, workers, queues, model choices and run access. Desktop 1.0.15 accepts a single inline file up to 1 MiB per lead message from iOS. Current signed files up to 32 MiB can be exported on HTTPS. General OS control and individual worker lifecycle management are unavailable.

## Verified locally

- The iOS app target excludes AgentCore and ConvokeMocks. Debug simulator and arm64 Release builds were checked for mock symbols and sample labels. See [architecture](ARCHITECTURE.md).
- Contract v1 pinned at 0ae7075, including [route inventory](../Contracts/v1/README.md), [schemas](../Contracts/v1/SCHEMAS.md) and recorded synthetic session. Desktop pairing changes are isolated on the local audit/desktop-pairing branch at e773167, based on 1.0.15. No installed app was replaced.
- 81 desktop tests across remote control, tunnel, notifications and orchestration. Loopback verification exercised actual HTTP with synthetic data. Three root Swift tests and 33 ConvokeKit tests passed including grouping, model permission, cache isolation, fail-closed flags, exact run, duplicate sends and stale approvals.
- 27 networking tests passed, including the desktop 1.0.15 handler on loopback with synthetic callbacks. The app bridge test covers read-only GET requests, history reuse, LAN trust and expiry using mock HTTP responses.
- Xcode 27 beta, unsigned Debug generic simulator and Release generic device builds succeeded. App Intents metadata skipped because the app has no App Intents dependency.

- Three UI tests passed on iPhone 17 Pro, iOS 27.0. Verified launch into pairing without chat tabs or Welcome content, invalid invitation recovery and HTTPS control consent reset after cancellation.

- Mac TCP test passed with the desktop handler, native QR decode and read-only Swift session. The separate loopback relay test verified QR rotation, revocation, authenticated control and read-only reconnection. All workspaces and file contents were synthetic. The installed application and real conversations were left untouched.

## Pending

- Actual iPhone camera capture, Windows execution, live internet pairing and provider execution, assistive technologies, signed archive and distribution remain unverified. The Mac created a temporary Quick Tunnel but the hostname failed readiness with ENOTFOUND. A later retry was rate limited. All test listeners were closed.
- Transport through 456cc9b and app workflows through 2a208c8 are integrated. Synthetic loopback runs against desktop handlers at 0ae7075 and 7d83340 verified scoped questions, selected worker delivery, stale queue rejection, exact-run stops, approvals and ambiguous sends. Networking independently exercised workspace operations. Test workspace controls interactively with a disposable desktop and verify revocation and path changes on a device.
- Owner decisions and upstream gaps are listed in [decisions](DECISIONS.md). No changes pushed to any remote.

## Verification order

Run Scripts/check.sh against the pinned checkout. Run the networking suite with the installed desktop server as described in Transport/ConvokeNetworking/README.md. Complete on-device QA before distributing to testers.
