// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "ConvokeKit", platforms: [.iOS(.v17), .macOS(.v14)],
    products: ["ConvokeDomain", "ConvokeMocks", "ConvokeRemote"].map {
        .library(name: $0, targets: [$0])
    },
    dependencies: [.package(path: "../Transport/ConvokeNetworking")],
    targets: [
        .target(name: "ConvokeDomain"),
        .target(name: "ConvokeMocks", dependencies: ["ConvokeDomain"]),
        .target(name: "ConvokeRemote", dependencies: ["ConvokeDomain", "ConvokeNetworking"]),
        .testTarget(name: "ConvokeKitTests", dependencies: ["ConvokeDomain", "ConvokeMocks", "ConvokeRemote", "ConvokeNetworking"])
    ]
)
