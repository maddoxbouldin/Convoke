# AgentCore fixtures

## Local directory

- Implemented the Swift 6 library, public summary type, and asynchronous directory protocol. The package uses the provisional iOS 17 minimum and has no external dependencies.
- Mocked the directory with three fixed, synthetic rows. Names, IDs, and state labels serve only as display examples. The desktop contract remains unverified.

## Verification

- All three Swift Testing tests passed on macOS with Apple Swift 6.4. They cover the exact synthetic list through `any AgentDirectory`, unique and stable IDs on repeated reads, and equality after a state change.
- Run `swift test` from the package root with full Xcode selected. On this host the standalone Command Line Tools lacked `Testing`, so the passing command was `DEVELOPER_DIR=/Applications/Xcode-beta.app/Contents/Developer xcrun swift test`.
- The library also passed a Swift 6 type-check for `arm64-apple-ios17.0` with the iPhoneOS 27 SDK and warnings treated as errors. This check covered compilation only.
- No outstanding fixture questions or blockers. Foundation can now inject `SampleDirectory()` into the app. Live integration still requires desktop evidence.

## Offline chat workflows

- Adopted the shared agent types from `384c846`. Preview chat detail now exposes synthetic workers for the active run and per-chat send eligibility. Preview approvals are enabled. Other capability sets remain restricted.
- With Xcode beta selected, `xcrun swift test --package-path ConvokeKit` passed 14 tests. Approval and stop cases failed with unsupported approvals before the preview change, then passed. Checks cover allow and deny, an altered request with the same ID, wrong chat, stopped run, stable worker identity, selection isolation and read-only sends.
- These tests exercise the local mock. Connection, retry and disconnect need the app workflow interface. No product decisions pending. Next step is to test the available lifecycle hooks.
