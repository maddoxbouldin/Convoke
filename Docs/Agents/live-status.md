# Live Activity integration

The app target and ConvokeActivity widget extension compile the same ActivityKit attributes. The extension receives bounded display rows and counts only. It has no networking, app group, credentials or push entitlement. The project version is 0.4.0 (19). CI still assigns its run-based build number to both targets.

Use the same development team on both targets. For a custom ID set the project build setting CONVOKE_BUNDLE_ID. The widget uses that ID plus .activity. For a re-signed IPA keep and sign PlugIns/ConvokeActivity.appex. The app suppresses activity requests if the signer strips the extension.

## Integration dependencies

- The app owner configures AgentLiveStatus.shared at startup and on session or preference changes. Feed directory and detail from the existing foreground reads using the pairing UUID. No extra desktop requests.
- ChatSummary.sidebarStatus is an optional string added by the integration branch. Desktop 1.0.52 (af40d52) folds worker runs and approvals into this status. Count each active conversation once. Only fresh approval details justify an Approval label. Use Input for a generic wait. Show a project only when the domain supplies its name.
- Hide names by default. With explicit opt-in, pass bounded names marked privacy sensitive. The widget replaces rows with a refresh prompt when content goes stale after 60 seconds. No updates are promised while suspended.
- Ignore historical completions on launch. Keep recently observed completions below active rows. On last completion briefly show a nameless summary. Remove active content on disconnect, revocation, desktop change or opt-out. A user dismissal suppresses restarts until work ends or the pairing or setting changes.

## Checks

On Windows, parsed the Swift sources and host test with tree-sitter, checked shell syntax, parsed both plists and the Xcode project and verified all object references, target dependency, embedded extension and ID relationship. The v1 loopback contract passed against the pinned desktop. Scripts/check.sh reached 80 of 81 desktop tests. The file-stream test failed twice at attachments.js line 106 with “An attachment changed on disk.”

Tests/LiveActivity/check.sh exercises projection, ordering, limits, completion, expiry and privacy in the macOS build workflow. Windows has no Xcode or Swift toolchain here. Run the host checks and both Xcode builds after integration. Verify on iPhone with synthetic chats, including multiple waits, opt-in labels, dismissal, disabled system permission, stale state, reconnect and switching desktops. Confirm the signer retains the widget.
