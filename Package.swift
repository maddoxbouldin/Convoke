// swift-tools-version: 6.0

import PackageDescription

let package = Package(
    name: "AgentCore",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "AgentCore", targets: ["AgentCore"])
    ],
    dependencies: [.package(path: "ConvokeKit")],
    targets: [
        .target(name: "AgentCore", dependencies: [.product(name: "ConvokeDomain", package: "ConvokeKit")]),
        .testTarget(name: "AgentCoreTests", dependencies: ["AgentCore"])
    ]
)
