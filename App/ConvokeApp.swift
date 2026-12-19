import SwiftUI
import Network
import ConvokeRemote

@main
struct ConvokeApp: App {
    @Environment(\.scenePhase) private var scenePhase
    @State private var desktop: DesktopBridge?
    @State private var controlSession = false
    @State private var expired = false
    @State private var networkRevision = 0

    private func expire(_ session: DesktopBridge) {
        guard desktop === session else { return }
        try? DesktopInvite.forget()
        desktop = nil
        expired = true
        Task { try? await session.disconnect() }
    }

    // Start before invitation review. A path change also invalidates an in-flight LAN confirmation.
    private func observePath() async {
        let paths = AsyncStream<Void> { events in
            let monitor = NWPathMonitor()
            monitor.pathUpdateHandler = { _ in events.yield(()) }
            events.onTermination = { _ in monitor.cancel() }
            monitor.start(queue: DispatchQueue(label: "Convoke.pairing.path"))
        }
        var initial = true
        for await _ in paths {
            defer { initial = false }
            guard !initial else { continue }
            if let desktop {
                if desktop.isLAN { expire(desktop) }
            } else {
                networkRevision += 1
            }
        }
    }

    private var settings: some View {
        NavigationStack {
            DesktopSettings(desktop: $desktop, controlSession: $controlSession,
                            onExpired: { expired = true })
                .id(networkRevision)
        }
    }

    var body: some Scene {
        WindowGroup {
            Group {
                if let desktop {
                    TabView {
                        NavigationStack {
                            DesktopChats(client: desktop) { expire(desktop) }
                        }
                        .tabItem { Label("Chats", systemImage: "bubble.left.and.bubble.right") }
                        NavigationStack {
                            WorkspaceView(client: desktop, onExpired: { expire(desktop) })
                        }
                        .tabItem { Label("Workspace", systemImage: "folder") }
                        settings
                            .tabItem { Label("Settings", systemImage: "gearshape") }
                    }
                } else {
                    settings
                }
            }
            .tint(Color(uiColor: UIColor { traits in
                traits.userInterfaceStyle == .dark ? UIColor(red: 0.35, green: 0.86, blue: 0.79, alpha: 1) : UIColor(red: 0.01, green: 0.40, blue: 0.43, alpha: 1)
            }))
            .id(desktop.map(ObjectIdentifier.init))
            .task { await observePath() }
            .onChange(of: desktop.map(ObjectIdentifier.init)) { _, id in
                if id == nil { controlSession = false }
            }
            .onChange(of: scenePhase) { _, phase in
                guard phase == .background, let current = desktop, current.isLAN else { return }
                expire(current)
            }
            .overlay {
                if scenePhase != .active {
                    Color(uiColor: .systemBackground).ignoresSafeArea()
                }
            }
            .alert("Desktop access ended", isPresented: $expired) {
                Button("OK") {}
            } message: {
                Text("Use a fresh invitation to reconnect.")
            }
        }
    }
}
