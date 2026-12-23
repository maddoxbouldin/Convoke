# Screens on iPhone

Screens is available from the connected tab bar even when no chat is selected. It requires an HTTPS workspace pairing and the desktop's Screen streaming setting. Viewing uses the existing read grant and bearer header. The stream accepts the paired origin, Convoke phone marker and expected response type. The viewer clears its frame and cancels its request when it leaves the foreground, changes monitor or disconnects. A changed display layout prompts the user to choose a monitor again.

The desktop contract uses `GET /remote/api/chats/screens` for discovery and `GET /remote/api/chats/screens/{id}` for JPEG frames with four-byte big-endian lengths. The client rejects frames over 4 MiB and keeps only the most recent pending frame. The existing iPhone orientations support landscape. The viewer starts aspect-fit and uses pinch to zoom and pan.

Windows verification covered Swift syntax, Git whitespace and the pinned desktop v1 loopback contract. The new Swift tests cover framed data, response validation, scope, revocation and disconnect during a stream. The simulator test opens Screens from a connected workspace without selecting a chat. These tests require the Apple toolchain. The live menu, pinch and landscape also need verification on an iPhone connected to a compatible desktop.
