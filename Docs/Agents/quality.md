# Desktop workflow QA

Branch `quality/prototype` starts at `3e3cb19`. The required project docs and desktop contract were reviewed. The baseline contract check passed against desktop `0ae7075eb33b210cbfcdb31baeace3b8fb221c29`.

## Evidence

- The original bridge passed the initial approval workflow but omitted the stop ID and returned the transport duplicate error. Integrate `contract/actions` at `f6c12a1` before running the new gate. No merge was made here.
- Five macOS tests use the real pinned desktop HTTP handler with an in-memory workspace. Desktop's injected tunnel and Swift transport keep all requests on 127.0.0.1. The generated invitation travels over a private pipe. No existing sessions, provider calls or external relay are used.
- Covered one accepted send per UUID, explicit retry after HTTP 409, a dropped receipt with no replay, allow and deny with a changed approval rejected before POST, and exact stop with a previous run rejected while its replacement keeps running.
- A disposable export of `3e3cb19` plus the QA files and only `ConvokeKit/Sources/ConvokeRemote` from `f6c12a1` passed the full gate. All 81 desktop, 3 root Swift and 20 ConvokeKit tests passed, including all five workflows and the v1 fixture check. Unsigned Debug simulator and Release device builds passed. The first host command timed out during Release and the full rerun passed using the same build directory.
- Standalone QA also passed the offline package run with the workflow suite disabled. No open questions. The lead should rerun the gate after integrating both branches. Real relay and device behavior are outside this loopback check.

## Commands

From the repository root with the trusted desktop checkout and locked ws dependency available as siblings, use absolute paths for a disposable export.

```sh
export DEVELOPER_DIR=/Applications/Xcode-beta.app/Contents/Developer
export NODE=/Applications/ChatGPT.app/Contents/Resources/node
export NODE_PATH="$PWD/../AuditDeps/node_modules"
desktop="$PWD/../DesktopAudit"
sh -n Scripts/check.sh
"$NODE" --check Scripts/desktop-workflow.cjs
"$NODE" Contracts/v1/verify.cjs "$desktop"
xcrun swift test --quiet --package-path ConvokeKit
Scripts/check.sh "$desktop"
```

For the five workflows alone after checking the pin, use the same environment and run

```sh
CONVOKE_NODE="$NODE" CONVOKE_DESKTOP_SERVER="$desktop/src/remote-control.js" \
    xcrun swift test --package-path ConvokeKit --filter DesktopWorkflowTests
```

## Mac QR integration

Branch `quality/pairing` starts at `2fa6941`. Reviewed the required docs and contract, installed Convoke 1.0.13 and the in-progress `tech/pairing` changes. The Mac ships its remote-control handler and QR encoder. Node 24.22.3 resolves `qrcode` from the installed handler. From `Tests/Pairing/relay.cjs` the same lookup returned `MODULE_NOT_FOUND` without NODE_PATH. Resolve the encoder relative to the trusted desktop path before starting any relay. The proposed Release opt-in for HTTPS controls differs from the recorded Debug-only decision. The lead owns that choice and the shared docs.

Next, exercise desktop QR generation, Swift decoding and desktop revocation with synthetic workspace callbacks on loopback. No public relay or camera is required.

The focused `workspaceQRRevocation` test passed on Xcode 27 beta with the installed handler. The workspace fixture sends only the port and QR PNG over a private pipe. It uses desktop's encoder at 320 px with margin 4. Swift Vision decodes each actual invitation. The test lists the workspace, sends and reads one synthetic message, switches sharing off and on, and routes the same simulated HTTPS origin to the replacement loopback listener. The old session expires, loses send capability and refuses another write. The new QR connects read-only and preserves the transcript. Next, check the rest of ConvokeKit against both installed and pinned desktop handlers.

### Verification and review

- All 24 ConvokeKit tests passed with the installed handler. Ten consecutive fresh QR runs passed. After tightening error redaction and rejecting request queries and fragments, all 24 passed again plus three fresh QR runs. The pinned `0ae7075` contract passed and 23 existing ConvokeKit tests passed with the opt-in QR test skipped. The audit checkout lacks the QR encoder.
- Reviewed `tech/pairing` at `499aa86`. Debug and optimized Swift pairing checks passed. HTTPS controls require explicit per-session consent and LAN remains read-only. Update the shared Release decision and verification notes before integration.
- Read-only review of the in-progress relay harness found the QR dependency issue resolved by desktop-relative module lookup. Swift type-check, Node and shell syntax, and rejection without explicit opt-in passed. One remaining race in `Tests/Pairing/relay.cjs` can start Swift after cancellation during QR generation. Recheck `closing` and `server.isCurrent(state)` after encoding and before spawn. No real tunnel, LAN interface, provider, camera or simulator was used. No other integration dependencies.
- Run the host check from the repository root with a trusted desktop installation. The installed handler and QR encoder run under standalone Node. Electron and the installed user's workspace are never opened.

```sh
DEVELOPER_DIR=/Applications/Xcode-beta.app/Contents/Developer \
CONVOKE_NODE=/Applications/ChatGPT.app/Contents/Resources/node \
CONVOKE_DESKTOP_SERVER=/Applications/Convoke.app/Contents/Resources/app/src/remote-control.js \
CONVOKE_DESKTOP_QR=1 \
    xcrun swift test --package-path ConvokeKit --jobs 2
```

## iOS 0.2.0 remote links
The macOS 26 run caught two remote root URLs classified as external links. Reject the decoded remote root with or without its trailing slash, plus all descendants. Added coverage for the slashless root. Windows passed the desktop v1 loopback contract against 1.0.41 and git diff --check. Swift and device validation require the Mac build and a signed install.
