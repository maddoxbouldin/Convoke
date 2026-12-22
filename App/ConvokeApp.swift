import SwiftUI
import Network
import ConvokeRemote

@main @MainActor
struct ConvokeApp: App {
    @Environment(\.scenePhase) private var scenePhase
    @State private var hub = DeviceHub()

    private func observePath() async {
        let paths = AsyncStream<Bool> { events in
            let monitor = NWPathMonitor()
            monitor.pathUpdateHandler = { path in events.yield(path.status == .satisfied) }
            events.onTermination = { _ in monitor.cancel() }
            monitor.start(queue: DispatchQueue(label: "Convoke.pairing.path"))
        }
        var initial = true
        for await _ in paths {
            defer { initial = false }
            guard !initial, !Task.isCancelled else { continue }
            hub.networkChanged()
        }
    }

    private var devices: some View {
        NavigationStack { DesktopSettings(hub: hub) }
    }

    private func connected(_ session: ActiveDesktop) -> some View {
        @Bindable var binding = hub
        return TabView(selection: $binding.tab) {
            if session.controls {
                FullRemote(session: session, ended: { expired in
                    hub.disconnect(session, expired: expired)
                })
                .tabItem { Label("Remote", systemImage: "display") }.tag(DeviceHub.Tab.remote)
            }
            NavigationStack {
                DesktopChats(client: session.bridge) { hub.disconnect(session, expired: true) }
            }
            .tabItem { Label("Chats", systemImage: "bubble.left.and.bubble.right") }.tag(DeviceHub.Tab.chats)
            NavigationStack {
                WorkspaceView(client: session.bridge) { hub.disconnect(session, expired: true) }
            }
            .tabItem { Label("Workspace", systemImage: "folder") }.tag(DeviceHub.Tab.workspace)
            devices.tabItem { Label("Devices", systemImage: "laptopcomputer.and.iphone") }.tag(DeviceHub.Tab.devices)
        }
        .id(session.id)
    }

    var body: some Scene {
        WindowGroup {
            ZStack {
                ConvokeStyle.canvas.ignoresSafeArea()
                if let session = hub.session { connected(session) }
                else {
                    #if DEBUG && targetEnvironment(simulator)
                    if ProcessInfo.processInfo.arguments.contains("-ChatFixture") {
                        NavigationStack { DesktopChats(client: ChatFixture()) {} }
                    } else { devices }
                    #else
                    devices
                    #endif
                }
            }
            .tint(ConvokeStyle.accent)
            .task { await observePath() }
            .onChange(of: scenePhase) { _, phase in
                if phase == .background {
                    hub.cancelOpening()
                    if hub.session?.invite.isLAN == true { hub.networkChanged() }
                }
            }
            .overlay {
                if scenePhase != .active {
                    ConvokeStyle.canvas.ignoresSafeArea().overlay { ConvokeMark(size: 52) }
                }
            }
        }
    }
}
