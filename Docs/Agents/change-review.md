# Chat files and change review

Present ChatReviewView(session:chatID:) as a sheet inside the active chat. The sheet has its own navigation stack. The app target discovers the Review folder automatically.

The desktop phone-activity.js serializer supplies sanitized file names, actions and optional counts. Only successful command edits, creations, deletions and renames appear under reported changes. Entries stay separate because two paths can have the same basename. A reported name never becomes a download request.

Shared unified diffs and explicit diff fences have expandable headers, local review marks and color-coded lines. The parser is display-only. UTF-8 attachment previews are limited to 512 KiB. Downloads and Files export reuse the HTTPS bridge's message and artifact checks. No new requests target a repository path. Remote-control.js offers no directory listing, full working-tree diff or Git mutation endpoints. The available transcript can be truncated.

## Verification

Windows tree-sitter Swift syntax and git diff --check passed. The pinned desktop v1 loopback contract passed. Scripts/check.sh reached 80 of 81 desktop tests passing. The pinned signed-artifact fixture failed in attachments.js openKnownFile with “An attachment changed on disk.” No desktop changes. The new Swift tests cover multi-file patches, CRLF, marker-like content, explicit fragments and change classification. Swift and Xcode are unavailable on this host, so compilation, Swift tests and simulator interaction checks remain outstanding. On iOS, check VoiceOver, expansion, search, session expiry, attachment removal while previewing, backgrounding and LAN read-only behavior.
