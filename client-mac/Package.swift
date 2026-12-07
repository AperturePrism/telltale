// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "DeviceMonitor",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "DeviceMonitor", targets: ["DeviceMonitor"])
    ],
    targets: [
        .executableTarget(
            name: "DeviceMonitor",
            path: "Sources/DeviceMonitor"
        )
    ]
)
