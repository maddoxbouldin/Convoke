# Convoke for iOS

[Preview builds](https://github.com/maddoxbouldin/Convoke/releases) · [Build and TestFlight setup](Docs/IOS-BUILDS.md)

Open Convoke.xcodeproj with Xcode 26 or later for native Liquid Glass styling on supported OS versions. Choose Convoke and an installed iOS simulator. Convoke opens to Devices. Pair your first computer with a QR code or an invitation link, then use the device list to switch between saved computers.

[Desktop companion](https://github.com/maddoxbouldin/Convoke) · Preview. LAN verified with Simulator. Live Tailscale testing was not run. Cloudflare could not complete its HTTPS readiness check on the test network.

## Run on your iPhone

Clone this repository. With GitHub CLI, run:

    git clone --branch ios-release --single-branch https://github.com/maddoxbouldin/Convoke.git Convoke-iOS
    cd Convoke-iOS
    open Convoke.xcodeproj

For an existing installation, keep the same app identifier and signing team. Set `CONVOKE_BUNDLE_ID` in the project build settings if you need a different identifier. The Live Activity extension uses that value with the suffix `.activity`.

This beta uses direct Xcode installation on iOS 17 or newer. Keep your account credentials and certificates in Xcode.

1. Open `Convoke.xcodeproj` in Xcode. In **Xcode → Settings → Apple Accounts**, sign in if needed.
2. Under **Signing & Capabilities**, select the same Apple development team or Personal Team for **Convoke** and **ConvokeActivity**. Leave automatic signing enabled.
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
2. Wait for desktop to start the listener and show a ready invitation. Internet uses the desktop's Cloudflare Quick Tunnel to its loopback TCP listener. Leave the desktop running. No manual port forwarding is required.
3. On iPhone, choose **Scan QR Code** on the first screen or under **Devices → Add a computer**, or paste the current link and tap **Review Invitation**. Camera access is optional. Keep the link and QR private.
4. Review the address and consent before connecting. Local HTTP exposes the invitation and content on the network. Use it only on a trusted network. Cloudflare terminates HTTPS for internet connections. No ATS exceptions are configured.

### Choose a view

**Inbox** groups chats by what needs attention, active work, unsent drafts, snoozed chats and settled work. Search or filter by computer and status. Swipe left on a chat to snooze it for an hour, or hold for more options. Snoozing only changes this phone’s Inbox. In **Devices**, use **Include in Inbox** to choose which other computers to show. The current computer stays visible. Switching computers closes the current session.

**Lock Screen** and **Dynamic Island** show how many shared chats are active and how many need a response. A chat includes its workers and counts once. Tap the activity to return to Inbox in a connected session. Use **… → Settings** to disable Live Activities or show names. Names are hidden by default. Foreground updates work without Apple push setup. Optional Background updates require a signed push-enabled app and a configured desktop.

**Command activity** and **Files & changes** are in the chat menu. View command receipts, exit codes, shared files and diffs there. Type `/` into an empty follow-up field for shortcuts to available tools. Select a shortcut to open it. Sending the draft as typed still sends ordinary text.

**Terminal, Git and Outbox** are available from the chat menu. Terminal and Git require explicit permission on the desktop. Outbox can send waiting text when the same authorized connection recovers. See [phone setup and limitations](Docs/Agents/workbench.md) for pairing, offline delivery and background updates.

**Drafts** in the new chat composer stores up to seven other drafts for this connection. Switching drafts keeps the selected model, project and attachment with the text. Drafts stay in memory and expire when you leave the session or quit. Nothing is sent automatically.

**Chats** opens directly after connecting. Swipe right or tap the menu to see every shared conversation, search by title or project, pin chats on this iPhone, or start a chat. Use **… → Find in chat** to jump to a loaded message. Long-press a message to copy or share it. On a saved computer, Convoke can reopen your last chat if the desktop still shares it. Tap the message field to reveal model and computer access controls. Model settings offer reasoning and speed when the paired desktop and provider support them. Use **… → Settings** to change the appearance or choose Queue or Steer for follow-ups. Access changes apply only to a live run that grants this control.

Use **+ → Camera**, **Photos** or **Files** for one attachment. Large still photos from the library are resized on this device to fit the 1 MiB inline limit. Use **Devices → Open browser tools** on a secure, interactive connection for larger videos, originals or multiple files. The microphone uses on-device speech recognition where available.

**Workspace** lets you open a chat, filter to active chats or start a conversation in a project. Tap a chat’s info button for details, workers and queue management. You can also open these from the conversation menu. **Devices** lets you switch computers, pair another desktop or disconnect. The computer controls what the phone can access.

**Screens** shows displays when the desktop grants screen streaming. LAN remains read-only and ends on backgrounding or a change of network. The app checks connections in the foreground. Keep the computer awake.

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
