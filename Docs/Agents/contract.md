# Desktop actions

## Contract review

Reviewed AGENTS, the shared docs, v1 routes and schemas, DesktopV1 and ConvokeNetworking. The current transport supports lead sends, exact-run stops and one-time approval decisions. No route, domain or permission changes were required.

## Implementation

- Explicit consent, HTTPS and a recognized profile enable actions for one pairing. Trusted HTTP remains read-only, including with injected transport.
- Each action checks fresh policy and target data. Ambiguous approval IDs are excluded. Reusing a send UUID after acceptance or unknown delivery fails before any request. The transport also blocks repeated stop and approval writes.
- Reads and writes share busy, disconnect and authenticated 401/403 handling. No automatic retries of writes. The session-only journal cannot deduplicate across pairings.

## Verification

- Xcode-beta passed all 15 ConvokeKit and 3 root package tests.
- A separate in-memory Swift check passed for LAN, disabled actions, unknown scope, pending questions, stale runs, changed or duplicate approvals, the exact stop header, send and decision payloads, duplicate writes, lost responses and write expiry. This check used synthetic responses and no live traffic.
- No open questions. The quality branch owns persistent workflow tests. The app must preserve send UUIDs across ambiguous outcomes and refresh after actions or conflicts. Live relay and device checks remain integration work.

## Management adapter baseline

- Reviewed the pinned route inventory, grant and truncation rules, source, and the lead's domain protocols. Reuse the existing transport and its write journal. Keep the confirmed HTTPS pairing requirement and the unencrypted LAN read-only.
- Implement the adapter in contract/management. Add synthetic tests for exact targets, missing grants, uncertain writes and read-only sessions. Networking owns wire formats and delivery bookkeeping. QA owns loopback workflows.
- Pending the expanded transport API. No live desktop credentials or upstream edits.

## Read mappings

- Mapped workspace choices, worker state, questions, pending updates, opaque artifacts, queue revisions, model labels and approvals. Added the redacted origin and typed error alias for Settings.
- Block access changes when any current approval is clipped or ambiguous. Auto and Full can immediately approve pending actions on desktop. LAN and unconsented sessions remain read-only.
- Xcode beta compiled the new mappings and the 15 enabled tests passed. Next wire the bridge operations and add adapter tests.
