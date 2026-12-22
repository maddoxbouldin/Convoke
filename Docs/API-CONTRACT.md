# Desktop compatibility

Use [desktop-remote.v1](../Contracts/v1/README.md) for the audited routes and [schemas](../Contracts/v1/SCHEMAS.md) for control semantics. Versioning belongs to iOS. Desktop exposes no API version.

## Recorded turn changes

On explicit View changes, the native app refreshes the chat, requires HTTPS and a current desktop permission grant, and fetches GET /remote/api/chats/{chatID}/changes/{runID} using the session bearer. The response includes runId and changes with path (basename only), action, patch, and truncated. No raw patches travel with normal chat polling. Desktop checks the active share and archived lead turn, excludes reads and directory entries, and caps patch text across the response at 262144 UTF-16 units, newest changes first. HTTP 409 means the connection lacks permission, and 404 can mean an older desktop or a missing turn. There is no fallback to filesystem reads. Like chat text, source lines can be visible to the HTTPS relay.

To run the compatible desktop integration test, set CONVOKE_DESKTOP_SERVER to the absolute path of the patched desktop src/remote-control.js, CONVOKE_NODE to the absolute path of Node, and CONVOKE_DESKTOP_PATCHES, CONVOKE_DESKTOP_ATTACHMENTS and CONVOKE_DESKTOP_QR to 1. Run swift test --package-path ConvokeKit with desktop dependencies available. The relay fixture uses loopback and synthetic data.
