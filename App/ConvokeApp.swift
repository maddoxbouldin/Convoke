import SwiftUI
import Network
import ConvokeRemote

@main @MainActor
struct ConvokeApp: App {
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage("convoke.appearance") private var appearance = "system"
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
        NativeChatShell(desktop: session, hub: hub).id(session.id)
    }

    @ViewBuilder private var content: some View {
        if let session = hub.session { connected(session) }
        else { devices }
    }

    var body: some Scene {
        WindowGroup {
            ZStack {
                ConvokeStyle.canvas.ignoresSafeArea()
                #if DEBUG && targetEnvironment(simulator)
                if ProcessInfo.processInfo.arguments.contains("-ChatFixture") {
                    FixtureRoot()
                } else if let sample = ProcessInfo.processInfo.environment["CONVOKE_LAYOUT"] {
                    SimulatorReview(screen: sample)
                } else { content }
                #else
                content
                #endif
            }
            .preferredColorScheme(appearance == "dark" ? .dark : appearance == "light" ? .light : nil)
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

#if DEBUG && targetEnvironment(simulator)
private struct FixtureRoot: View {
    @State private var session = ChatSession(client: ChatFixture(), onExpired: {})
    @FocusState private var focused: Bool
    var body: some View {
        NavigationStack {
            NavigationLink("Preview check") {
                DesktopTranscript(session: session, chat: ChatFixture().summary, focused: $focused,
                                  manage: {}, agents: {}, jump: nil)
            }
        }
    }
}
#endif
