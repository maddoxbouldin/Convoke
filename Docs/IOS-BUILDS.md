# Convoke iOS builds

Push to `ios-release` from Windows or another computer. GitHub runs Xcode, tests the Swift core and creates a separate [iOS prerelease](https://github.com/maddoxbouldin/Convoke/releases) for each passing build. The version suffix is the workflow run number plus two. The latest desktop updater stays on the stable channel.

The IPA is unsigned. It must be signed and provisioned before use on an iPhone. For local development follow the README. To use the simulator ZIP on an Apple Silicon Mac, unzip it, boot an iOS 17+ simulator and run `xcrun simctl install booted Convoke.app`.

Keep and sign the embedded `PlugIns/ConvokeActivity.appex` with the same team as the main app. Its identifier must be `IOS_BUNDLE_ID` followed by `.activity`. Signers that remove extensions leave Inbox available inside Convoke but disable Lock Screen status.

## Optional TestFlight setup

1. Enroll in the Apple Developer Program. Register an explicit App ID and create a matching iOS app in App Store Connect. Enable automatic signing and grant the team API key access to provisioning and cloud-managed distribution signing.
2. In GitHub Settings → Environments, create `testflight`. Restrict deployments to the `ios-release` branch and require a trusted reviewer where available. Set environment variables `IOS_TEAM_ID` and `IOS_BUNDLE_ID`. Set environment secrets `ASC_KEY_ID`, `ASC_ISSUER_ID` and `ASC_PRIVATE_KEY` (the entire multiline .p8 key). Never commit signing credentials.
3. Set the repository Actions variable `IOS_TESTFLIGHT_ENABLED` to `true` only when ready. Push a new commit to ios-release. The protected job archives with automatic signing and uploads directly to App Store Connect. GitHub never receives the signed archive as a release asset.
4. Check processing, export compliance, and tester groups in App Store Connect. External testing may require Apple review. If a build number was already accepted, push a new commit for a new number.
