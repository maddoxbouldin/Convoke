# Desktop file export

- Reviewed the pinned contract and phone artifact projection on 0ae7075. Only lead messages carry signed file, image and video references. The existing transport validates the paired origin and exact relative path, omits bearer credentials and limits each download to 32 MiB.
- Scope is an explicit Save to Files action on supported HTTPS pairings. No desktop write grant is required for a read. LAN, sample chats, folders and unsigned references stay display-only.
- Implemented ArtifactService on DesktopBridge. Every request refreshes the scope and chat, resolves the exact message and artifact metadata and delegates the signed read to DesktopClient. A single foreground refresh can wait for a concurrent file read and vice versa. Writes still fail when busy.
- Xcode beta host build succeeded. All seven dedicated synthetic tests passed with two jobs, covering stale files, unsafe names, malformed routes, revoked pairing, LAN, concurrent refresh and disconnect. Next, connect the SwiftUI exporter. No simulator, tunnel or live pairing in this worktree.
