# ConvokeNetworking

Swift 6 library for iOS 17+ and macOS 14+. No third-party Swift dependencies. Add this folder as a local Swift package and link the ConvokeNetworking product. Use one DesktopClient actor for the application. Only one active computer is supported. The actor serializes access and rejects overlapping operations with busy. Multiple clients sharing a vault would break this guarantee.

## Host integration

1. At launch call `try await client.restore()`. Show `pairedOrigin`, `snapshot`, `state`, and `isStale`. A restored snapshot is read-only until refresh succeeds. Use a foreground task for `await client.observeNetwork()`. On background entry cancel foreground tasks and call `await client.networkChanged(available: false)` to invalidate in-flight work and LAN trust. Restart the monitor on return.
2. Scan the invitation shown by the intended Desktop using an upright CGImage with `try Invitation(qrImage: frame)` off the main thread. Alternatively pass the entire pasted Desktop phone link to `try Invitation(secureFieldText)`. Clear sensitive fields and discard the frame immediately. No browser, universal link handler, PIN exchange, analytics or automatic clipboard reads. Host owns camera UI and NSCameraUsageDescription.
3. Present the parsed origin, mode, and optional chat hint for confirmation. The hint does not limit bearer access. For LAN require explicit confirmation of trusted Wi-Fi and warn that the local HTTP link can expose content and credentials to network attackers. Prefer HTTPS on untrusted networks. Call `try await client.pair(invitation, trustedLAN: confirmed)`. Only a validated Desktop directory saves trust. Never log invitations, requests, response bodies, signed URLs, Keychain contents or snapshots.
4. Use NSLocalNetworkUsageDescription in the app. Keep ATS enabled globally. Evaluate NSAllowsLocalNetworking for LAN only on the supported OS versions. This library adds no plist exceptions. Numeric local HTTP access and permission prompts must be tested in a signed host. Do not ship LAN on networks where cleartext is unacceptable.
5. Run one selection-scoped foreground poll. Cancel it on a change of chat or agent. Pass a nil chat ID for the list only. Ignore callbacks from an old selection. Reconfirm a changed LAN via `confirmTrustedLAN()` before resuming. On disconnect also discard all host copies, notifications, and draft operation IDs.

```swift
let client = DesktopClient()
let invite = try Invitation(secureFieldText)
// After reviewing the origin and any LAN warning
let directory = try await client.pair(invite, trustedLAN: userConfirmedLAN)
let selected = directory.chats.first { $0.id == invite.chatID } ?? directory.chats.first
try await client.poll(chatID: selected?.id) { state, snapshot, stale in
    await viewModel.render(state, snapshot, stale)
}
```

The default transport is ephemeral with no cookies, credential store, URL cache, or redirects. JSON requires the phone marker and expected MIME type. Native requests time out after 7 seconds idle or 30 seconds total per attempt. Responses cap at 12 MiB JSON and 32 MiB per signed artifact. Downloads require a current, matching artifact projection and never send the pairing bearer. Folders have no download. Treat downloaded bytes as untrusted. The host decides how to display them safely.

## Connection state machine

| Event | Result | Recovery |
| --- | --- | --- |
| Fresh start or explicit disconnect | disconnected | Pair after confirmation |
| Candidate submitted | connecting | Validate directory and mode before committing |
| Successful pair or refresh | online | Snapshot is fresh for at most 15 seconds |
| Restore, write, malformed refresh or path transition | stale or needsLANConfirmation | Keep cached data read-only. Confirm LAN then refresh |
| No path, timeout or interrupted LAN | offline | Recheck on path changes and foreground polling |
| Relay unavailable | relayUnavailable | Retry the same origin or rescan the current Desktop link |
| HTTP 429 | rateLimited(until) | Suppress requests until Retry-After or the 60-second fallback |
| Desktop-marked 401 | expired | Cancel activity, erase local state and pair again |
| Permission denied or conflict | stale | Refresh permissions and question IDs. Never escalate automatically |
| Selected chat disappears | stale | Remove cached selection and return to directory |
| Keychain failure | storageFailure | Surface failure and retry after unlock. A failed deletion requires retry |

Explicit `disconnect()` cancels transport, invalidates late responses and clears this installation's trust and encrypted cache. It cannot retract a command already received by Desktop. Device-only, non-synchronizing Keychain storage is accessible only when unlocked. Its random per-pairing key seals the latest directory and selected chat using AES-GCM in Caches with complete file protection. A missing or corrupt file forces a fresh read. Check cacheWriteFailed for degraded offline behavior. The OS may evict cached data. Use nil cacheURL for memory-only storage.

## Protocol evidence and reconciliation

Reviewed Desktop revision [0ae7075](https://github.com/maddoxbouldin/Convoke/tree/0ae7075eb33b210cbfcdb31baeace3b8fb221c29/src), especially remote-control.js lines 74–109, 147–394, 467–482, 568–701, 805–846, 928–1204, remote-control.test.js, remote/app.js, phone-activity.js, phone-artifacts.js, quick-tunnel.js and live-room-internet.js.

* Desktop issues a 43-character base64url bearer in the fragment of /remote/. No token refresh, expiry timestamp or per-device revoke route. Stop sharing all chats for the affected invitation scope or turn off workspace phone access on Desktop to invalidate the shared session. Removing one shared chat can leave other chats accessible. An unreachable listener cannot prove revocation.
* GET /remote/api/chats and /remote/api/chats/{id} synchronize the visible directory and selected conversation. Send X-Convoke-History, X-Convoke-Agent and X-Convoke-Agent-History when applicable. Missing unchanged history is merged only on matching IDs and versions. Optional fields are replaced on each poll. A running chat or worker uses 1.1 seconds, idle 4.5 seconds, recovery 7 seconds. There is no event stream. Only transient reads have up to two jittered retries. Desktop allows 300 authenticated requests and 12 writes per minute per session.
* POST suffixes /messages and /agents/{agentID}/messages return 202. Pass the current Question to send an answer. POST /approvals requires a matching live grant and pending approval and returns 200. Never queue offline commands. A disabled grant is authoritative. GET /artifacts/{signedHandle} is separately authorized by Desktop.
* Assign one stable UUID per prompt intent before the first tap. Reuse that ID for duplicate UI events and persist it with any retained draft. Approval identity uses chat and approval ID regardless of decision. A keyed fingerprint is saved before transmission. The Keychain journal grows with unique operations for the pairing lifetime and fails closed on storage error. Explicit rejection such as a conflict releases the reservation. Acknowledgement means accepted, not completed. Refresh to reconcile. Consult delivery after interruption or cancellation. If uncertain, keep the action disabled, inspect the refreshed transcript, queue or pending approvals and verify on Desktop. Matching text or a missing approval cannot prove execution. Never generate a new ID automatically. A new pairing clears the journal. Exactly-once delivery across devices or new pairings requires Desktop support.

## Connectivity decisions

Current invitations select either a private IPv4 HTTP listener on a dynamic port or a single-label trycloudflare.com HTTPS origin. There is no simultaneous trusted fallback for that invitation. Desktop probes the quick tunnel and retries provisioning. A restored route can change hostname while preserving the bearer. Use `renewRelay` with a fresh Desktop QR or pasted link. It checks same-session credentials and validates the replacement before retaining the journal. A changed credential requires explicit disconnect and new pairing. No forwarding to discovered or redirected hosts.

For persistent access, propose Desktop-generated identity keys pinned by QR, a signed short-lived endpoint record with monotonic revision and expiry, and an authenticated rendezvous service or a managed stable hostname. Require proof of Desktop key possession before releasing any credential to a new origin. Add per-device keys and server revocation there. No new hosting or DNS changes were provisioned. Current quick tunnels cannot guarantee unattended recovery.

Desktop does not publish Bonjour. A future opt-in LAN mode could advertise _convoke._tcp while enabled with only an opaque identity and protocol version. Use NWBrowser and NSBonjourServices in the host, authenticate with pinned TLS, then prefer a verified LAN path over a verified relay. Never put secrets in TXT records. This requires Desktop changes before automatic switching is safe.

## Verification

Run `swift test` for the offline suite. On macOS enable the real server test with a trusted Node executable and the installed Desktop server module.

```sh
CONVOKE_NODE="$(command -v node)" \
CONVOKE_DESKTOP_SERVER="/Applications/Convoke.app/Contents/Resources/app/src/remote-control.js" \
swift test
```

The integration test launches the actual Desktop remote-control module with an in-memory workspace bound to loopback. The invitation travels over a private pipe. No existing Desktop sessions, files, provider calls or real action approvals are used. The mock transport records HTTP methods only. Tests use an injected memory vault. Signed-device Keychain access, camera permissions, LAN privacy prompts, actual Wi-Fi transitions and a public Cloudflare route remain device validation work.

## Lead controls

Use send with steer enabled for a lead follow-up. Desktop may queue it instead. While a question is outstanding, supply its current identity for a lead answer. Use changeQueue with the visible item ID and version for edit, removal or steering. Desktop checks the revision for edit and removal. Steering sends only the item ID so a concurrent edit can change what Desktop steers. Use stop with the current stopRunId for a controllable lead. Refresh after each operation and reconcile against the returned queue and run state. Never automatically repeat an uncertain operation.
