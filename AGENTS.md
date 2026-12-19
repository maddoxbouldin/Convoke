# Convoke iOS

Read Docs/STATUS.md, Docs/DECISIONS.md, Docs/ARCHITECTURE.md and Docs/API-CONTRACT.md before editing. Start a separate Git worktree from integrated main. Limit each change to owned paths. Use focused commits and record validation, gaps and dependencies in Docs/Agents/<role>.md. Do not push to desktop or modify its checkout. Desktop patches require separate branch or fork authorization. No real invites, keys, signed URLs, private conversations or signing material in logs or Git.

## Ownership

| Specialist | Branch prefix | Exclusive files |
|---|---|---|
| Desktop source auditor | audit/ | Docs/API-CONTRACT.md, Contracts/v1/verify.cjs, Docs/Agents/audit.md |
| Swift architecture | swift/ | ConvokeKit/Sources/ConvokeDomain/, ConvokeKit/Sources/ConvokeMocks/, Sources/AgentCore/, Docs/Agents/swift.md |
| API contract and compatibility | contract/ | Contracts/ except verify.cjs, ConvokeKit/Sources/ConvokeRemote/, Docs/Agents/contract.md |
| Integration and code review | quality/ | ConvokeKit/Tests/, Tests/, Scripts/, Docs/Agents/quality.md |

Tech lead owns App/ConvokeApp.swift, Convoke.xcodeproj, both package manifests, README, shared Docs, AGENTS and final integration. Networking owns Transport/ConvokeNetworking/ and Docs/Agents/networking.md on integration/desktop. UI branches each own a single App/Features/<Feature>/ subtree and role note. Preserve historical foundation and fixture notes.

## Merge process

1. Review desktop evidence and sanitized fixtures before a protocol change. Stage additive protocol, mock and test changes together. Keep the old interface until consumers migrate.
2. Branch feature and transport work from that baseline. Use existing synchronized App folders and SwiftPM target folders for new files. Only the lead adds products, dependencies, navigation and entitlements. Avoid generated workspace or user files.
3. Reconcile with latest main in the isolated worktree. Run Scripts/check.sh with the pinned desktop checkout. Check staged diff, paths, fixture provenance, revocation, stale results and UI availability. Separate protocol evidence from any real-device claims.
4. Lead reviews and integrates one green branch at a time, reruns checks, and fast-forwards clean main. Revert individual commits on regression. No forced updates or deployment as part of integration.
