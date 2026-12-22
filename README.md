# Convoke for iOS

[Preview builds](https://github.com/maddoxbouldin/Convoke/releases) · [Build and TestFlight setup](Docs/IOS-BUILDS.md)

Open Convoke.xcodeproj with Xcode 26 or later for native Liquid Glass styling on supported OS versions. Choose Convoke and an installed iOS simulator. Convoke opens to Devices. Pair your first computer with a QR code or an invitation link, then use the device list to switch between saved computers.

[Desktop companion](https://github.com/maddoxbouldin/Convoke) · Preview. LAN verified with Simulator. Live Tailscale testing was not run. Cloudflare HTTPS pairing passed with a temporary workspace and the iOS QR decoder and networking client running on macOS. A physical camera scan was not part of that test.

## Run on your iPhone

Clone the iOS branch with Git. To test [the pending iOS changes](https://github.com/maddoxbouldin/Convoke/pull/3) before they merge, run `gh pr checkout 3` inside the cloned folder before opening Xcode. The DNS and recorded diff fixes require [the companion desktop changes](https://github.com/maddoxbouldin/Convoke/pull/2).

    git clone --branch ios-release --single-branch https://github.com/maddoxbouldin/Convoke.git Convoke-iOS
    cd Convoke-iOS
    open Convoke.xcodeproj

This is an Xcode source release, not an App Store download. If the bundle identifier is unavailable, choose a unique one under Signing & Capabilities and use the same identifier on subsequent upgrades.

This beta uses direct Xcode installation on iOS 17 or newer. Version 0.3.1 has a separate bundle ID and automatic signing enabled. Keep your account credentials and certificates in Xcode.

1. Open `Convoke.xcodeproj` in Xcode. In **Xcode → Settings → Apple Accounts**, sign in if needed.
2. In the project navigator select **Convoke → Targets → Convoke → Signing & Capabilities**. Choose your Apple development team or Personal Team. Leave automatic signing enabled.
3. Connect and unlock the iPhone. Trust the Mac and enable **Settings → Privacy & Security → Developer Mode** on the iPhone if prompted. Select the physical iPhone as the run destination.
4. Choose **Product → Run**. Xcode signs and installs the app. On launch, the first screen offers **Scan QR Code** and **Paste a link**. No chat or workspace is available until you connect.

If your phone still has the previous demo app, use the app that Xcode just launched. The beta uses a separate identifier and does not remove older installations. For a Personal Team, Xcode may require periodic re-signing.

## Remote access

### Keep your computers available

1. Join the same Tailscale network on the iPhone and each computer. Desktop Serve needs MagicDNS, HTTPS certificates and port 8443.
2. On each computer, open **Settings → Remote Control** and choose **Tailscale**. Enable **Resume private access** before **Allow phone access**. Keep Convoke running and the computer awake. Review desktop permissions after a restart.
3. Scan each code, verify the displayed computer address, name the computer, and leave **Remember this desktop** on. The private invitation stays in the unlocked iPhone’s device-only Keychain.
4. Open **Devices**. The list checks each saved computer on return and every 25 seconds while visible. Pull to refresh. **Offline** means the computer is unreachable. **Pair again** means the saved link lost access. A temporary outage keeps the pairing.
5. Use **Open chats** for the interactive native client or **… → View read-only** to browse. Disconnecting keeps the saved computer. **Forget device** removes its key from this phone. Revoke access for all devices by turning off sharing on the desktop.

Internet mode uses a temporary Cloudflare address and requires a new scan when the address changes. LAN is only for trusted local networks. Do not expose the LAN port to the public internet.

## Pair a Mac or Windows PC

1. On the computer, open Convoke **Settings → Remote Control**. Choose Tailscale, Internet or Local network. Review the workspace permissions before enabling **Allow phone access**. To share fewer chats, use the individual chat Remote Control panel instead.
2. Wait for the QR code. In Internet mode, Cloudflare can take several minutes to publish the address. Keep Convoke open while it checks DNS and HTTPS. Turning phone access off cancels the request. Starting again creates a different address and restarts the wait. No manual port forwarding is required.
3. On iPhone, choose **Scan QR Code** on the first screen or under **Devices → Add a computer**, or paste the current link and tap **Review Invitation**. Camera access is optional. Keep the link and QR private.
4. Review the address and consent before connecting. Local HTTP exposes the invitation and content on the network. Use it only on a trusted network. Cloudflare terminates HTTPS for internet connections. No ATS exceptions are configured.

### Choose a view

**Chats** opens directly after connecting. Swipe right or tap the menu to see every shared conversation, search by title or project, pin chats on this iPhone, or start a chat. Use **… → Find in chat** to jump to a loaded message. Long-press a message to copy or share it. On a saved computer, Convoke can reopen your last chat if the desktop still shares it. Tap the message field to reveal model and computer access controls. Model settings offer reasoning and speed when the paired desktop and provider support them. Use **… → Settings** to change the appearance or choose Queue or Steer for follow-ups. Access changes apply only to a live run that grants this control.

Use **+ → Camera**, **Photos** or **Files** for one attachment. Large still photos from the library are resized on this device to fit the 1 MiB inline limit. Use **Devices → Open browser tools** on a secure, interactive connection for larger videos, originals or multiple files. The microphone uses on-device speech recognition where available.

**Workspace** lets you open a chat, filter to active chats or start a conversation in a project. Tap a chat’s info button for details, workers and queue management. You can also open these from the conversation menu. **Devices** lets you switch computers, pair another desktop or disconnect. The computer controls what the phone can access.

LAN remains read-only and ends on backgrounding or a change of network. The app checks connections in the foreground. It does not keep the phone awake, stream an OS desktop, or wake a sleeping computer.

See [remote capability boundaries](Docs/ARCHITECTURE.md#desktop-control-boundaries) for scope and permission differences. If the tunnel changes, disconnect and review its new invitation.

### Native attachments and changes

In **Chats**, open a writable desktop conversation and tap **+** to take a photo, choose a photo or file, or paste. You can also paste an image directly in the text field. The preview stays in your draft while you edit the caption. Remove or replace it before sending. Tap the arrow and confirm to send both together. The native client supports one file up to 1 MiB per message and resizes photos. Read-only sessions and answers to desktop questions do not accept attachments.

Open a shared image over HTTPS to zoom, save to Photos or export to Files. The desktop serves original bytes for previews, which can use mobile data. Reply actions let you copy, read aloud, or share. Tap **View changes** for the recorded patch on a compatible desktop with desktop permissions granted to that chat. Red minus lines are deletions and green plus lines are additions. A patch may be partial or unavailable. Cloudflare can see these contents. Only grant permissions to a trusted link.

For local installation, select the same signing team for **Convoke** and **ConvokeLauncher**. If necessary, change the project-level **CONVOKE_ID** setting to a unique identifier. The widget derives its ID from this setting. Once installed, long-press your Lock Screen, choose Customize, then add the Convoke launcher to the widget area.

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
