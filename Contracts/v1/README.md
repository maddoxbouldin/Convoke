# desktop-remote.v1

Audited [maddoxbouldin/Convoke](https://github.com/maddoxbouldin/Convoke/tree/0ae7075eb33b210cbfcdb31baeace3b8fb221c29/src) at 0ae7075eb33b210cbfcdb31baeace3b8fb221c29. Paths below are under src/. This is an iOS compatibility profile for the existing unversioned HTTP service. Never send a speculative version header. Preserve this directory for breaking changes and add a sibling version with its own fixtures.

## Pairing and transport

remote-control.js 74–109, 435–566, 928–1052, 1053–1279 and remote/app.js 370–565

1. Desktop enables chat or workspace sharing. Use its current URL ending in /remote/#key=<secret>&chat=<optional-id>. The secret is 32 random bytes encoded as 43 unpadded base64url characters. The web UI accepts 32–128 during parsing, removes the fragment with replaceState, keeps the key and selected ID in sessionStorage and sends Authorization Bearer followed by the key. The server enforces exactly 43 characters and constant-time comparison. Never put the fragment in HTTP, logs, diagnostics or user defaults. There is no login, refresh, logout, list-devices or remote enable endpoint.
2. Each scope has an independent listener, key, turns and grants. Chat links can see **all currently enabled nonarchived chats in that session**. The fragment chat is a selection hint. Workspace links include all active saved chats, including future additions. Disconnect locally by cancelling work and clearing credentials, drafts and caches. Only the desktop can revoke sharing. Revocation invalidates scoped grants and aborts tracked work. Refresh the invite if the tunnel origin changes.
3. LAN is HTTP bound to a selected IPv4 interface. Allowed peers are private IPv4, loopback or link-local. LAN observers can read credentials and data. Internet uses a loopback listener and HTTPS through Cloudflare Quick Tunnel. The relay terminates TLS. quick-tunnel.js checks binary digests, retries transient provisioning errors and waits for registration. live-room-internet.js and the remote session verify the route via HEAD readiness and a random X-Convoke-Room value. The listener can survive relay renewal. Never forward a credential to a new origin automatically.
4. Host and any supplied Origin must match exactly. Static assets are public. For JSON use Accept application/json, omit cookies, disable caches and redirects, require X-Convoke-Phone equal to 1, reject unexpected content and keep the paired origin fixed. Web requests time out at 7 seconds. GET list refreshes when at least 4 seconds old. Visible detail polls at 650 ms for the first 15 s running, then 1100 ms, also 1100 for active workers, 4500 idle, 7000 offline. Suppress overlapping polls, pause when hidden, discard replies from obsolete session, selection or send revisions.

## Route inventory

B = /remote/api/chats. C = B/{chatId}. IDs in route segments match [A-Za-z0-9_-]{1,160}. W means workspace only. Optional desktop callbacks also gate availability. Unrecognized methods or absent handlers generally return 404. JSON writes use application/json without Content-Encoding. Send only documented keys. JSON body limit 120512 bytes. Text is nonblank, trimmed after checking 20000 UTF-16 units. Empty body means no transfer encoding and no nonzero length.

| Method and path | Input and gate | Success |
|---|---|---|
| GET B | Bearer | 200 {chats:[Summary],mode:lan or internet,appearance?,scope?:workspace,projects?:[{id,name}]} newest first |
| GET C | optional history and agent headers below | 200 {chat:Detail} |
| POST B | W {text,projectId:string or null,clientMessageId?,selection?} | 201 {chat:Summary}, creates on first send and opens desktop |
| POST C/open | W empty | 200 {accepted:true}, focuses desktop |
| GET B/models | W draft | 200 Catalog |
| GET C/model | model callback | 200 Catalog |
| POST C/model | idle lead, Selection | 200 {model:Display} |
| POST C/rename | {title} trimmed 1–120 | 200 {title} |
| POST C/messages | {text,followUpMode?:queue or steer,questionRunId?,questionId?} | 202 Receipt |
| POST C/agents/{agentId}/messages | non-lead selected agent with canSend, {text} | 202 Receipt |
| POST C/stop | empty, X-Convoke-Run equals current stopRunId | 202 {accepted:true} |
| POST C/queue/{messageId}/steer | empty | 202 Receipt |
| POST C/queue/{messageId}/edit | {version,text} | 200 {accepted:true,version} |
| POST C/queue/{messageId}/remove | {version} | 200 {accepted:true} |
| POST C/approvals | desktop grant, {id,decision:allow or deny} | 200 {permissions:Permissions} |
| POST C/permissions | desktop grant, {runId,accessMode:ask or auto or full} | 200 {permissions:Permissions} |
| POST B/dictation or C/dictation | W for B, audio/wav, 9665536 bytes max, one at a time | 200 {text}, desktop OpenAI configuration required |
| GET or HEAD C/artifacts/{signedHandle} | signed URL, optional Range | 200 or 206 media, 416 invalid range |

See [schemas and errors](SCHEMAS.md).

Run node Contracts/v1/verify.cjs /path/to/Convoke with recent Node and desktop lockfile dependencies available. Real loopback HTTP against createRemoteControl with a synthetic workspace checks auth failure, grant denial, invalid and accepted sends, list, full detail and omitted history against session.json. Use --record only for reviewed fixture updates.
