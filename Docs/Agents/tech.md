# Integration
Merged desktop transport 7234d89. AgentCore now aliases ConvokeDomain agent types. ChatDetail carries agents and a default-denied send flag. Integration builds pending. No desktop edits.

Integrated fixture workflows and linked the session-only desktop bridge. ConvokeKit passed 15 host tests including synthetic HTTP 401 and 403 invalidation, history reuse and a GET-only request trace. Read-only remains the default. Next check app composition and unsigned builds. No new product decision needed.

Composed the native Desktop tab and shared chat navigation. Added explicit trust review, memory-only pairing, disconnect, foreground refresh and scoped agent status. Synthetic sessions support allow once, deny, send and stop. Generic Debug simulator compilation emitted no errors. Interactive QA remains blocked by missing simulator runtime. Next run the pinned gate with the networking update.

Integrated networking through 24ee735. Scripts/check.sh passed against pinned desktop 0ae7075 with 81 desktop tests, loopback fixture verification, 3 core and 15 ConvokeKit tests, unsigned Debug simulator and Release device builds. Networking passed all 15 tests with installed desktop and synthetic callbacks. Confirmed Release local network usage text. No simulator runtime installed. Next verify paste, pairing, expiry, accessibility and privacy prompts on a device. Desktop actions remain disabled in the app. No signing or upstream changes.

## Prototype integration
Started tech/prototype from 3e3cb19. Added session-only, default-off Debug controls for HTTPS invitations, a privacy cover when inactive and a stable container for the sample loading task. No LAN writes or Release control toggle. Build awaits contract/actions. Simulator runtime absent. Next integrate bridge and UI, verify command delivery and review.

Integrated f6c12a1 for the action bridge. Parsed the app entry point and ran all 15 network tests including installed desktop loopback with synthetic callbacks. Full app gate and independent review pending. No runtime installed. Next integrate QA and Chats.

Simulator QA: authorized iOS 27 runtime download in progress. Added a shared scheme and UI smoke tests in 1f63454. Generic simulator build-for-testing produced a populated test configuration. Execution pending runtime installation and Chats integration. No decision needed.

Integrated 66058cd and d82d66b. Scripts/check.sh passed on 07657b6 with standalone Node 24.22.3 and Xcode 27 beta. All 81 desktop, 3 root and 20 ConvokeKit tests passed including 5 real handler workflows with synthetic callbacks and a substituted relay. Debug simulator and unsigned Release device builds passed. Electron as Node failed fixture startup because the isolated subprocess drops its mode flag. Use standalone Node. The separate 15 networking tests passed. Owner authorized runtime installation and testing. No live provider or relay tests. Next finish independent review and fast-forward local main.

## Simulator QA
Installed iOS 27.0 build 24A5423a using Xcode beta. The iPhone 17 Pro simulator booted and Convoke was installed. Fixed the Debug architecture mismatch in 722a8c5. Standard build-for-testing passed on that destination without overrides. XCTest stalled in XCTWaiter during runner bootstrap before either case ran. A separate headless launch command reached the 120 second host timeout. Simulator shut down after severe system load. No UI pass or confirmed app launch. No decision needed. Retry on a recovered host with full Xcode selected.

`xcodebuild -project Convoke.xcodeproj -scheme Convoke -destination 'platform=iOS Simulator,name=iPhone 17 Pro,OS=27.0' -parallel-testing-enabled NO test`

Independent review follow-up after integration. Hooked up network monitoring and background disconnect for LAN, restricted approval decisions below desktop truncation boundaries, and preserved editable drafts when dispatch is definitively rejected. Added loopback regression coverage. Validation pending. Simulator startup overloaded the host. Avoid further retries until load recovers.

Review fixes verified. The full pinned gate passed with 81 desktop tests, 3 root tests, 21 ConvokeKit tests including six desktop workflows, and Debug simulator and unsigned Release device builds. The unchanged transport passed 15 tests separately. Both XCUITests compiled but XCTest failed to start before host timeouts. Simulator shut down, load still elevated. LAN path transitions, foreground return, real relay and provider execution remain unverified. No pushes. Next retry UI tests on a recovered host.

## Remote management domain

Added optional DesktopManagement and read snapshots, preserving sample clients. Swift 6 typecheck passed. Bridge and feature integration pending. No open questions.

Shared baseline for feature authors is tech/control. DesktopManagement exposes capabilities and DesktopState.approvals, and WorkerDetail adds optional model, activity and update. ChatMessage has artifact metadata and ArtifactService supports scoped reads. ManagementPolicy.swift reserved for the workspace agent. DesktopSettings takes onExpired before resetSample. Existing Debug HTTPS opt-in retained. Camera descriptions validated by plutil. Package regression passed with desktop workflows skipped pending integration. Next integrate the feature branches and run the full gate. Peer messaging hit a delivery limit.

Integrated networking 367515f and recorded scope and grant differences between the installed and upstream desktop sources. Project camera configuration and SwiftUI root syntax checked. Root integration awaits feature commits, then run pinned checks and unsigned builds.

Verified domain invariants for pending questions and exact stops using synthetic data. Added optional filename metadata from upstream 7d83340. Ensure queue actions fail closed for unexpected attachments during integration.

Integrated pending Settings and workspace sources and active networking through 456cc9b. Debug and Release consent tests passed. Added missing DesktopManagement conformance in the isolated integration tree after contract work stopped at read mappings. Worker and queue views pending. No new desktop routes.

## Integrated control checks

Completed worker and queue UI and connected the Workspace tab. Merged networking through 456cc9b. The pinned gate passed including Debug simulator and unsigned Release device builds. Following the gate, two new loopback cases raised ConvokeKit to 23 passing tests on both desktop handlers. Corrected a test-only stop callback before rerunning. Debug and Release consent checks passed. Both simulator UI tests passed on iPhone 17 Pro, iOS 27.0 (52.933 seconds). No credentials, real conversations, provider calls, public tunnels or remote pushes. Host load rose during UI startup. Further work is live Mac and Windows pairing and hardware QR testing. No outstanding implementation questions.

## Pairing integration
Started tech/pairing from 2fa6941. Settings offers per-session, default-off controls for confirmed HTTPS invitations in both configurations. LAN stays read-only. Desktop remains authoritative. No credential storage, OS permission changes or deployment. Next run pairing policy checks and disposable Cloudflare verification.

Debug and Release policy tests passed. Tested live Mac TCP using the 1.0.15 handler, desktop QR encoder, Vision decode, Swift bridge pairing and synthetic read. LAN refused controls and the listener closed. Quick Tunnel registration reached route verification. New hostname failed to resolve (ENOTFOUND) including a delayed lookup. Kept desktop readiness, TLS and marker checks in place. Test relay was closed. No private workspace or provider. Next integrate local revocation checks and transfer functionality.

Integrated QR revocation, upload transport and signed artifact read support. Addressed review by checking the session revision again between QR rendering and handoff. Added the file picker and confirmation to the lead composer, scoped to the current chat and control grant. Reuses the delivery journal. One file up to 1 MiB on the 1.0.15 desktop path. Next run Swift, simulator and desktop checks.

Completed export UI from the specialist's worktree and connected it to scoped HTTPS artifact downloads. Debug build-for-testing passed. Added regression tests for 1.0.15 uploads through the app bridge including duplicate blocking and question priority. Corrected synthetic sender metadata to match desktop. All 33 ConvokeKit and 27 networking tests passed with 1.0.15. Cloudflare rate limited new test sessions after DNS failure, so further public attempts stopped. Tests always closed their listeners. Pending iPhone UI verification and pinned gate.

iPhone 17 Pro simulator on iOS 27.0 passed three XCUITests in two runs. The first combined run exceeded the host limit. The focused test initially tapped the row instead of the native toggle. It now verifies the switch value and permission reset after cancellation. Sample send, approve, stop, navigation, directory, pairing menu and invalid invitation passed. Both Debug and Release policy tests and 50 tests on the isolated desktop pairing branch e773167 passed. No actual camera capture or real account operations. Next verify the older pinned baseline and local main.

Final gate on 0ae7075 passed, including 81 desktop tests, v1 compatibility, 3 root tests, the ConvokeKit suite and unsigned simulator and device builds. Two opt-in tests (QR and inline transfer) skipped on the older pin and passed with 1.0.15. No production signing or remote pushes. Retest public readiness when Cloudflare permits new links, then verify with physical iPhone and Windows. Scope remains Convoke-only pending explicit OS control clarification.

## Phone beta — tech/phone-beta

- 1a9bc24 removed sample clients, fixture target membership and demo UI. Unpaired sessions open Settings. Connected sessions require confirmation for chat actions. See README for local iPhone installation.
- Scripts/check.sh passed against DesktopAudit 0ae7075. All 81 desktop, 3 root and 33 ConvokeKit tests passed, as did loopback contract verification and Debug simulator and unsigned Release arm64 builds. Checked executables for old mock markers. After a combined command timeout, test-without-building passed all three iPhone 17 Pro iOS 27.0 UI tests.
- No valid signing identity was available. Team and unique identifier selection, installation and physical phone pairing are pending. The main worktree has pre-existing local Xcode project edits. Preserve them during integration.

## Device beta integration

Isolated tech/device-beta builds on the pairing-only app in tech/phone-beta. The main checkout had Xcode formatting changes. Compared parsed projects, preserved the Xcode format and excluded both mock products. Set a distinct beta identifier, version 0.1.0 (2) and automatic signing with no personal team committed. The simulator test build passed. The signed device build stopped at missing development team and the Mac reported zero valid signing identities. Owner asked to select a team in Xcode. Next verify the unsigned arm64 application, simulator tests and local integration.

Device beta checks passed for iPhone 17 Pro simulator on iOS 27.0. All three UI tests passed, covering unpaired startup without tabs or welcome chat, invalid invitation and consent reset. Release compiled for arm64. Both packaged builds passed checks for sample labels and mock symbols, beta version and permissions. The independent source review found no sample UI or loss of connected functionality. Signing remains blocked until the owner selects a development team in Xcode. Physical iPhone install and live pairing remain unverified.

## iOS release automation

The iOS branch uses GitHub-hosted Xcode for device and simulator previews. TestFlight needs Apple credentials. No device installation or Apple distribution verified.

## 0.2.0 Devices and mobile experience

Integrated against ios-release cb2aec6. The contributor’s public iOS main eb762dd and fork branch 4be8714 are ancestors. Their application sources are present. Packaging and icon changes from the dedicated release branch remain in place. No desktop source or deployment changes.

The new device list supports saved private computers, authenticated reachability, replacement, naming, read-only viewing and explicit control sessions. Setup identifies Tailscale persistence and temporary links separately. Chat spacing, controls and input design reference the [ChatGPT iPhone gallery](https://apps.apple.com/us/app/chatgpt/id6448311069) and [Claude iPhone gallery](https://apps.apple.com/us/app/claude-by-anthropic/id6473753684). The mark, palette and Remote UI follow Convoke.

The iOS workflow now runs the ConvokeKit, transport and pairing tests before packaging. The desktop 1.0.40 remote suite passed all 40 tests with Node 24.22.1 on Windows, including the Windows attachment cases that failed under Node 22. Source validation uses changed-file Swift syntax parsing and Git whitespace checks. SwiftUI rendering, Swift compilation, Tailscale and revocation with two physical hosts, VoiceOver, WebKit file transfer and dictation on an iPhone still need an Apple test environment. No real invite was used.

To check on device, pair two hosts and verify unique names. Background the app, stop sharing on one and disconnect the other from the network. Return to Devices, check for Pair again and Offline respectively, then repair and reconnect. Check that forgotten entries stay removed after restart. Review the read-only and control paths, switch while a read is pending, and verify isolation of chats, microphone permission, file picker, downloads and manual disconnect.
