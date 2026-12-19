# Convoke for iOS

[Preview builds](https://github.com/maddoxbouldin/Convoke/releases) · [Build and TestFlight setup](Docs/IOS-BUILDS.md)

Open Convoke.xcodeproj with Xcode 26 or later for native Liquid Glass styling on supported OS versions. Choose Convoke and an installed iOS simulator. The app opens Settings for pairing. Chats and Workspace appear only during a desktop session. Disconnecting or losing access returns to Settings.

[Desktop companion](https://github.com/maddoxbouldin/Convoke) · Preview. LAN verified with Simulator. Live Tailscale testing was not run. Cloudflare could not complete its HTTPS readiness check on the test network.

## Run on your iPhone

Clone this repository. With GitHub CLI, run:

    git clone --branch ios-release --single-branch https://github.com/maddoxbouldin/Convoke.git Convoke-iOS
    cd Convoke-iOS
    open Convoke.xcodeproj

This is an Xcode source release, not an App Store download. If the bundle identifier is unavailable, choose a unique one under Signing & Capabilities and use the same identifier on subsequent upgrades.

This beta uses direct Xcode installation on iOS 17 or newer. Version 0.1.0 (2) has a separate bundle ID and automatic signing enabled. Keep your account credentials and certificates in Xcode.

1. Open `Convoke.xcodeproj` in Xcode. In **Xcode → Settings → Apple Accounts**, sign in if needed.
2. In the project navigator select **Convoke → Targets → Convoke → Signing & Capabilities**. Choose your Apple development team or Personal Team. Leave automatic signing enabled.
3. Connect and unlock the iPhone. Trust the Mac and enable **Settings → Privacy & Security → Developer Mode** on the iPhone if prompted. Select the physical iPhone as the run destination.
4. Choose **Product → Run**. Xcode signs and installs the app. On launch, **Settings** should show **Scan QR Code** and an invitation field. No chat or workspace is available until you connect.

If your phone still has the previous demo app, use the app that Xcode just launched. The beta uses a separate identifier and does not remove older installations. For a Personal Team, Xcode may require periodic re-signing.

## Remote access

For an existing Tailscale network, choose **Tailscale · Private** on the desktop. Both devices need access to the same private network. Desktop Serve requires MagicDNS, HTTPS certificates and port 8443. Choose **Resume private access** before sharing if you want the link to survive desktop restarts. On iPhone, check that the exact device name matches, then optionally enable **Remember this desktop**. This saves the invitation in device-only Keychain and reconnects read-only on launch. Disconnect to forget it and re-pair for controls. Keep the desktop awake and running.

Internet mode uses a temporary Cloudflare address and requires a new scan when the address changes. LAN is only for trusted local networks. Do not expose the LAN port to the public internet.

## Pair a Mac or Windows PC

1. On the computer, open Convoke **Settings → Remote Control**. Choose Tailscale, Internet or Local network. Review the workspace permissions before enabling **Allow phone access**. To share fewer chats, use the individual chat Remote Control panel instead.
2. Wait for desktop to start the listener and show a ready invitation. Internet uses the desktop's Cloudflare Quick Tunnel to its loopback TCP listener. Leave the desktop running. No manual port forwarding is required.
3. On iPhone, open **Settings → Scan QR Code**, or paste the current link and tap **Review Invitation**. Camera access is optional. Keep the link and QR private.
4. Review the address and consent before connecting. Local HTTP exposes the invitation and content on the network. Use it only on a trusted network. Cloudflare terminates HTTPS for internet connections. No ATS exceptions are configured.

Desktop chats show messages and scoped agents. Connections start read-only. Review an HTTPS invitation and turn on **Enable desktop controls** before connecting. This applies to all chats in the sharing session and resets on the next invitation. LAN stays read-only. Both Debug and Release support the same HTTPS opt-in. LAN access ends when the app backgrounds or loses network trust. Reconnect with a trusted invitation. The app refreshes the visible chat or list every five seconds while active and every two seconds for a running chat. Updates use foreground polling. Use Settings → Disconnect before switching desktops. This clears the app session but does not revoke sharing on the desktop. Stop sharing there to revoke access. Only Tailscale links can be remembered.

Use **Workspace** for chat creation, focus, rename, eligible models, queue changes and worker messages. In a shared chat the paperclip sends one file up to 1 MiB with the current draft after confirmation. This needs desktop 1.0.15 attachment support. Older desktops can reject the request and no text-only fallback runs. Save supported shared files to Files over HTTPS. Desktop access here means the operations exposed by Convoke. The app does not stream the operating system screen or inject mouse or keyboard events.

See [remote capability boundaries](Docs/ARCHITECTURE.md#desktop-control-boundaries) for scope and permission differences. If the tunnel changes, disconnect and review its new invitation.

## Try the prototype

Use a disposable desktop chat with no sensitive data. Messages can use provider credits. Open the shared chat and send a short message. Check the desktop for delivery and the eventual reply. An accepted message may be queued. If delivery is uncertain, check the desktop before starting another message. The app never automatically resends it.

In Workspace, select a chat to manage its workers, queue, model or run access. Workspace sharing also supports creating a chat and explicitly opening one on desktop. Use Chats for question replies and steering. Changes to run access can immediately allow pending requests.

During a controllable lead run, confirm Stop and verify that only the selected run ends. To review a permission request, check the effective phone permissions for that chat on desktop. Verify the request details before allowing or denying it. A changed request requires another review. Review requests that reach the phone’s text limits on desktop. Revoke sharing on desktop and check that the next foreground refresh ends the session.

The app compiles App and links ConvokeDomain and ConvokeRemote. AgentCore and ConvokeMocks remain available to host tests only. Keep SwiftUI in App. See [the dependency graph](Docs/ARCHITECTURE.md).

## Checks

Run from the checkout with full Xcode selected.

```sh
sh Tests/Pairing/check.sh
xcrun swift test
xcrun swift test --package-path ConvokeKit
xcrun swift test --package-path Transport/ConvokeNetworking
xcodebuild -project Convoke.xcodeproj -scheme Convoke -configuration Debug -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
```

For the full gate run `Scripts/check.sh /path/to/Convoke` from the repository root. Use a trusted checkout at the revision in [the API contract](Contracts/v1/README.md) with its locked Node dependencies available. NODE can point to a standalone Node 22+ executable. The isolated test process does not inherit Electron mode settings. NODE_PATH can point to an isolated node_modules containing the locked ws dependency. Select full Xcode via DEVELOPER_DIR if Command Line Tools is active.

On a simulator, verify pairing appears on launch, invalid invitations allow retry and cancellation resets consent. Check VoiceOver row order, largest Dynamic Type, rotation and dark mode.

## Disposable pairing checks on macOS

With standalone Node, desktop dependencies including qrcode and Xcode available, run the following from this repository. Supply a trusted desktop source tree. The first check uses no network. The second opens a temporary LAN listener with a synthetic workspace. Replace `lan` with `internet` only to explicitly test a public Quick Tunnel. Internet mode can download the desktop’s hash-checked relay binary. The check sends the QR to Swift through a private pipe, closes the listener and leaves real chats and providers untouched.

```sh
sh Tests/Pairing/check.sh
CONVOKE_TEST_RELAY=1 sh Tests/Pairing/live.sh ../Desktop-Pairing lan
```

## Release dependencies

This device beta uses app.convoke.ios.beta.beaf166d477c3. Before TestFlight, confirm the bundle identifier, Apple team and App Store Connect record. Provide release icons and privacy declarations, verify authenticated desktop operation on device, and validate a signed archive. Keep signing material outside Git.

See AGENTS.md and Docs/STATUS.md before contributing.
