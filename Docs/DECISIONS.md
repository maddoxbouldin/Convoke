# Decisions

## Accepted

- The owner selected iOS 17. Use Swift 6, native SwiftUI navigation and controls, and local SwiftPM modules. A macOS 14 package floor permits host tests. No third-party iOS packages. Keep local Git history independent of desktop. No remote publication.
- Keep AgentCore and ConvokeMocks outside the app. A connected DesktopBridge supplies native chat and agent data. Remote loads the same desktop’s own mobile page after a successful HTTPS controls handshake. The synchronized App folder and package target discovery avoid editing the project for each Swift file. The integration lead owns the one-time product links.
- Desktop remains the system of record for provider execution, orchestration, workspace data, approval policy and revocation. iOS has a local compatibility version and does not assume new endpoints.
- Launch into Devices and return there after disconnect or expiry. No ATS exceptions, paid hosting or embedded credentials. The iPhone beta uses Xcode automatic signing and a separate bundle ID. Choose the signing team locally. TestFlight distribution requires separate approval and configuration.

- Keep one active interactive session across the app. The owner requested a saved multi-computer roster. Save only confirmed private Tailscale invitations and keep control consent per session. An authenticated presence check does not enable writes.
- Group existing chats by desktop project. Opening an existing chat navigates locally and reads its transcript without changing desktop focus. Creating a chat is separate and currently opens it on desktop.
- Allow provider and model changes for an eligible lead only when the desktop explicitly permits them. Require a fresh chat catalog and validate the provider, model and optional reasoning mode together.

## Display defaults

Preserve desktop recency within projects and order projects by their first chat. Put chats with unknown membership last under “Shared chats”. Never infer membership from titles, paths or draft choices.

## Upstream candidates requiring separate authorization

The current API suffices for scoped polling, basic chat and limited controls. The separate local desktop branch audit/desktop-pairing contains pairing changes only. No upstream changes were pushed. Scope any future changes to a separately authorized branch or fork.

| Need | Desktop addition | Current fallback |
|---|---|---|
| Reliable optional operation discovery | authenticated protocol version and flags per session, chat and worker, including lead send eligibility | infer only verified flags, suppress unknown operations |
| Group chats by desktop project | nullable projectId on summaries with stable IDs | Shared chats in desktop order |
| Revocable phone trust | per-device credentials, expiry, rotation and explicit revocation, authenticated relay migration | re-pair after expiry or origin change |
| Safe recovery after dropped writes | idempotency and delivery lookup for sends, decisions and controls | reconcile by refresh, no automatic replay |
| Background alerts | scoped opt-in push with opaque events and revocation | foreground polling |
| Worker lifecycle or upload capability discovery | explicit authorized endpoints, limits and capability flags | hide unavailable actions |

For LAN confidentiality prefer an authenticated encrypted transport before enabling sensitive operations. Plain HTTP pairing exposes credentials to the local network. No product decision should weaken the desktop action grant.

## Prototype controls

Both build configurations offer explicit permission per HTTPS pairing to send lead messages, stop an exact run and resolve granted approval requests. LAN remains read-only because it is unencrypted. The Release control toggle is available for prototype testing. Distribution and signing remain separate. This opt-in cannot change desktop grants. Test control paths with synthetic inputs and the pinned loopback handler. Test real provider execution only with an authorized account and cost approval.
