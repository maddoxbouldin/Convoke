# Phone attachment delivery

Branch `integration/attachments` from `2fa6941`.

## Contract review

- Audited Desktop `7d83340`, `src/remote-control.js` lines 21–24, 705–779, 795–821 and 1198. Existing lead send uses `POST /remote/api/chats/{chatId}/messages` with `text` and `attachments` containing objects with exactly `name` and canonical `base64`. Expect HTTP 202 and `accepted: true`. The desktop requires its attachment store. The older v1 baseline does not advertise this feature. Never probe or fall back to sending text alone.
- Phone limit is **one file, 1 to 1,048,576 bytes (1 MiB)**. Require a nonblank base filename of at most 255 UTF-16 units without path separators or control characters. Reject `.` and `..`. Caption may be empty, up to 20,000 UTF-16 units. The desktop allows up to four files and 14 MiB of inline JSON.
- Integration should use `AttachmentService.sendAttachment(_:name:data:chatID:operationID:)` and `AttachmentLimits.maxBytes` with existing authorized lead sends. Read bounded bytes before sending, retain a single UUID per intent, and refresh after dispatch. Pending questions take priority. Never replay uncertain writes.

## Implementation

- Added the domain service and limit. The independent networking package enforces the same byte limit and shares prompt checks, the UUID journal and 202 receipt validation with plain sends. Only inline attachments get a 2 MiB encoded limit. Ordinary JSON remains capped at 120,512 bytes.

## Verification

- Xcode-beta host runs passed with `xcrun swift test -j 2` in both packages. ConvokeKit passed 23 tests. ConvokeNetworking passed 27 tests including four new tests for input limits, chat and question checks, rejection without fallback and journal recovery without replay.
- The Desktop-Pairing handler matched `7d83340`. Using the networking README loopback setup with `CONVOKE_DESKTOP_ATTACHMENTS=1`, the handler decoded one 1 MiB file with an empty caption. The in-memory attachment store checked every byte, the synthetic workspace received the default queue mode and the refreshed transcript returned the filename. Both existing loopback scenarios also passed against `0ae7075` with the upload check disabled.
- No outstanding transport questions. The integration lead owns bridge authorization, bounded file selection and presentation. A receipt confirms acceptance only.
