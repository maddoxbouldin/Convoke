// swift-tools-version: 6.0
import PackageDescription
let package = Package(
    name: "ConvokeNetworking",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "ConvokeNetworking", targets: ["ConvokeNetworking"])],
    targets: [
        .target(name: "ConvokeNetworking"),
        .testTarget(name: "ConvokeNetworkingTests", dependencies: ["ConvokeNetworking"])
    ]
)
