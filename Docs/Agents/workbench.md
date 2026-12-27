# Using the iPhone workbench

Build 20 needs the matching desktop changes on `feature/phone-workbench` for terminal access, Git operations, delivery receipts and background push updates. Older desktops still support the existing command history and shared files.

## Terminal and Git

1. On the desktop, open **Settings → Remote Control**. Stop any existing phone link. Choose Tailscale HTTPS or Internet. Use Tailscale if both devices are on it.
2. Enable **Use desktop permissions** and **Terminal and Git on iPhone**. Optionally choose one preview port between 1024 and 65535. Start phone access with a new workspace link.
3. On iPhone, pair using that link and allow controls. Open a shared chat with **Full access** and a workspace, then select **… → Terminal** or **Git**.

Anyone with that link can run commands as your desktop user. Keep it private. The shell starts in the workspace and has your account’s access beyond it. This permission is off by default, unavailable on plain LAN links and requires a fresh opt-in after restarting phone access. Stop access to revoke it. Idle terminals expire after ten minutes.

The optional preview reads HTTP pages and same-site assets from the selected port on 127.0.0.1. Use a trusted development server. Requests are GET only, with a 2 MiB limit per resource. WebSockets, hot reload and arbitrary TCP forwarding are unsupported.

Git lets you browse files and diffs, stage and unstage files, commit, switch or create branches, and review fast-forward updates. Writes require a shared repository root. Use the desktop for repositories with local Git checks or custom drivers. GitHub fetch and push use your desktop Git credentials. To review pull requests, request changes, approve or merge, sign in to GitHub CLI on that computer or provide GH_TOKEN or GITHUB_TOKEN to the desktop process. Confirm writes after reviewing the current revision.

## Offline messages

The Outbox can hold up to 30 pending messages. Waiting lead chat text can send automatically in the foreground after the same authorized connection recovers. Approvals block later messages in that chat. On saved private computers, pending text uses iOS complete file protection. Temporary connections keep text in memory. After a relaunch, pairing change or 24 hours, review held messages before sending. Drafts, attachments, live steers, stops and answers never auto-send from the Outbox. If a response is lost, Convoke checks for a receipt on compatible computers and avoids replaying an uncertain send.

## Background updates

**… → Settings → Show agent activity → Background updates** lets the active computer refresh a running Live Activity while iOS suspends the app. Keep the desktop and its phone access running. The foreground Inbox can combine computers. Background pushes report counts and statuses from the active computer only, with names hidden. Registration lasts up to eight hours and delivery depends on Apple.

- Use an Apple signing profile with Push Notifications enabled for the app ID, keep the widget extension, and set `CONVOKE_PUSH_ENTITLEMENTS=Config/ConvokePush.entitlements` on the app target. The TestFlight script selects push entitlements by default. See [Apple’s ActivityKit push guide](https://developer.apple.com/documentation/activitykit/starting-and-updating-live-activities-with-activitykit-push-notifications).
- On the desktop set `CONVOKE_APNS_TEAM_ID`, `CONVOKE_APNS_KEY_ID`, `CONVOKE_APNS_KEY_PATH` (absolute path to your private .p8 file outside the repo), `CONVOKE_APNS_BUNDLE_ID` (the signed app ID) and `CONVOKE_APNS_ENVIRONMENT` (`sandbox` or `production`). Follow [Apple’s token-based APNs setup](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns). Never put a signing key in the app.

## Validation

Windows checks covered the pinned desktop contract and the new desktop loopback, simulated APNs and GitHub responses, temporary Git repositories and a real PowerShell session with revocation. The PTY helper emitted a cleanup warning after the process exited. Swift 6 parsing targeted arm64 iOS 17. A hosted Windows harness passed 47 tests with Apple-specific services substituted. Xcode compilation and iPhone UI, live APNs, real GitHub writes and signed installation still require separate verification.
