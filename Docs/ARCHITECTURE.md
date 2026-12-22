# Architecture

The iOS 17 app uses Swift 6, SwiftUI and a local SwiftPM package. Arrows mean imports or direct dependencies.

```mermaid
graph TD
  App[ConvokeApp] --> Chats[DesktopChats]
  App --> Settings[DesktopSettings]
  Mocks[ConvokeMocks] --> Domain
  Chats --> Domain[ConvokeDomain]
  Remote[ConvokeRemote DesktopV1] --> Domain
  Tests[ConvokeKitTests] --> Mocks
  Tests --> Remote
  Tests --> Fixtures[Contracts/v1/session.json]
  Loopback[verify.cjs] --> Fixtures
  Loopback --> Desktop[Desktop createRemoteControl]
  App --> Bridge[DesktopBridge]
  Bridge --> Remote
  Bridge --> Network[ConvokeNetworking]
  Network --> Desktop
```

## Boundaries

ConvokeApp opens Devices. DeviceHub holds the current session and last observed reachability. DesktopLibrary owns the device-only Keychain inventory. It then injects the active DesktopBridge into Chats and Workspace. AgentCore and ConvokeMocks stay outside the app target. Keep views on the main actor, credentials and request coordination outside SwiftUI, and state changes scoped to a pairing. A 202 response requires reconciliation.

The transport branch owns network IO, secrets, delivery tracking and polling. Its Directory and Chat are transport DTOs. Only domain values may cross into views. The session-only bridge maps DTOs into domain data and reuses DesktopV1 policy, preserving capability fields and cached history. SwiftUI schedules foreground reads every five seconds (two for running chats) using DesktopClient.refresh. Do not also start DesktopClient.poll. Debug and Release expose a per-invitation opt-in for HTTPS controls. LAN remains read-only. ChatSession serializes foreground reads and user actions, cancels obsolete tasks and rechecks exact targets. The bridge independently validates permissions before dispatch. Retain a UUID per user send intent across ambiguous outcomes. The UUID is local for existing chats. Never retry automatically. Bind decisions to an exact fresh Approval and chat. Discard stale results when the user changes pairing, chat or worker.

## Pairing and navigation

The app owns one active client across scenes. A successful device switch closes the previous session and replaces the tab hierarchy. On disconnect or authenticated 401/403 the bridge closes. Revocation leaves an identifiable row for replacement. The foreground roster uses up to four concurrent authenticated directory reads with a four-second deadline, an explicit refresh gesture and a 25-second interval. A transient outage never deletes the key. An identity check prevents a stale expiry callback from closing a newer session. Never replay a write on a new pairing.

Use ChatSection.grouped on the current pairing’s newest-first list. DesktopProject is a domain value supplied by mocks or a verified adapter. DesktopV1 leaves it nil because the audited summaries omit membership. Group by stable project ID and retain unknown chats in Shared chats. A project section grants no additional access.

Selecting an existing chat pushes its transcript and reads via chat(id:). Never send POST C/open on selection or restoration. Creation has a distinct desktop focus side effect.

### Remote on iPhone

Only a verified HTTPS session with controls enabled can present FullRemote. The desktop serves its mobile HTML, styles, scripts and permission checks. Each pairing has a nonpersistent WKWebView and can load only its own /remote/ document. The invitation key uses the desktop’s established fragment flow. Cross-origin redirects are refused. Standard external web links require confirmation. An isolated script observes disconnect and expiry without receiving messages or credentials from the page. The approved origin may prompt for microphone use. Downloads are limited to the paired artifact route and use a protected temporary directory and the iOS share sheet.

The table below describes the native adapter. Remote follows the paired desktop’s feature set, including its own attachment limits, delivery receipts and dictation.

## Capability negotiation

1. Require a trusted origin, authenticated response, expected content type and X-Convoke-Phone marker before decoding. Index and detail must match the requested resource. A missing transcript requires a matching cached version from the same session or an unconditional refetch.
2. Map the audited unversioned shape to local version 1. Unknown explicit versions or absent feature lists in Capabilities grant nothing. Ignore unknown feature names and additive fields. Unknown mode, scope or status falls back to display only. Keep legacy support separate from any future explicit manifest.
3. DesktopV1 derives a fresh snapshot for each detail. Only expose an action in the intersection of implemented client methods, recognized protocol, scope, current grant and current target. Require a live canStop and valid run ID, explicit canSteer, nonrunning canChangeModel with a catalog choice, selected worker canSend, or a granted current approval. Questions suspend ordinary send in this policy. Unsupported capabilities stay hidden. Stale or offline snapshots must disable writes even when cached flags were true.
4. Revalidate before dispatch. Reconcile on conflict, clear grants on denial and reset the session on expiry. Flags improve presentation. Desktop remains the authority. Never probe writes to discover support.

See [the contract](API-CONTRACT.md) for transport limits and [decisions](DECISIONS.md) for gaps.

## Desktop control boundaries

The phone operates on Convoke resources through the desktop HTTP handler. It cannot enable sharing, open an OS desktop session, or control other applications. The Cloudflare relay carries authenticated HTTP requests and responses. Updates use foreground polling. There is no incoming listener on iOS.

| Resource | Read | Interactive operation and desktop requirement |
|---|---|---|
| Link | Review QR or manual origin | Desktop starts and revokes sharing. The phone disconnects locally. |
| Workspace | List shared chats and draft projects | Create with first message or explicitly focus on computer only under workspace scope. |
| Chat | Transcript, pending output, question and activity | Send to eligible lead, steer when allowed, answer current question, rename or stop exact lead run. |
| Phone queue | Current remote items | Edit or remove current version, steer where eligible. No queue resume route. |
| Workers | Shared roster and selected transcript | Send only to the selected eligible worker. Spawn, configure and stop individual workers on desktop. |
| Model | Current display and catalog | Apply an available provider, model and reasoning mode on an eligible idle lead. |
| Permissions | Effective grant and visible requests | Review current approval or change current run access only when granted. |
| Files | Desktop references | Signed artifact reads require an exact current message and HTTPS. Desktop 1.0.15 supports inline attachments. The client sends a single file up to 1 MiB to the lead with explicit confirmation and the normal operation journal. |

DesktopManagement supplements ConvokeClient. A mock implementing only the original protocols continues to work offline. DesktopState carries chat, permissions, worker and queue values from a single refresh. Compare operation targets against a fresh snapshot. Retain operation IDs through uncertain outcomes. ArtifactService uses metadata and IDs so signed paths stay inside the transport.

Desktop 1.0.13 (0ae7075) is the regression baseline. In 1.0.15 (7d83340) inspect **Use desktop permissions** before enabling workspace sharing. Individual restrictions may apply. Never infer grants from workspace scope. Use the returned permissions for the selected chat. These are source findings. See [status](STATUS.md) for actual test coverage.
