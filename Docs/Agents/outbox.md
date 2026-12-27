# Offline messages and drafts

Use the chat menu’s Outbox to review or cancel messages from any shared chat on the current computer. Text entered during a connection loss stays editable. Choose Send on reconnect to enqueue it. A normal lead text send also enters Outbox if the preparatory read loses contact before any write. Up to 30 messages can wait. Different chats are independent. Messages in a chat send in order, including while viewing another tab. The app has to be in the foreground with the same interactive session.

Before a message leaves the phone, a fresh chat read checks sharing, write access, approvals, pending questions and queue state. A new session, an expired intent (24 hours), a changed grant or a definite refusal requires review. Unconfirmed dispatches block later sends in that chat until manually removed. Neither ambiguous writes nor pending actions such as a steer, attachment, answer, approval or stop are replayed. The desktop remains authoritative.

A saved computer keeps text drafts and pending messages in an atomic, file-protected Application Support file excluded from iCloud Backup. The saved computer ID scopes the file. A subsequent authorized connection restores only shared chats. A replacement link or Forget removes the file and invalidates stale writes. The phone keeps attachments and question responses in memory for the current session only. Temporary links have no disk outbox.

## Integration and checks

The shell supplies the saved device ID and control grant to ChatSession, adds OutboxMonitor with the current NewChatDraft, ActiveDesktop and DeviceHub, and presents OutboxView from the chat menu. No new desktop endpoints or dependencies.

On Windows, Swift 6.2.3 parsed the UI sources and executed Tests/Outbox/OutboxTests.swift with synthetic desktop fixtures and temporary host modules. The checks cover ordering, cancellation, expiry, restored draft/model choices, permission loss, cancelled connections, duplicate suppression, cross-session isolation and interrupted sends. The 81 pinned desktop tests and v1 loopback passed with Node 24. Scripts/check.sh stopped at xcrun. Run sh Tests/Outbox/check.sh on macOS and verify iPhone network transitions, file protection, background suspension and VoiceOver with a test computer.
