#if DEBUG && targetEnvironment(simulator)
import ConvokeRemote
import SwiftUI

struct SimulatorReview: View {
    let screen: String
    @State private var hub = DeviceHub()
    @State private var desktop: ActiveDesktop?
    @State private var failed = false

    var body: some View {
        Group {
            if let desktop {
                NativeChatShell(desktop: desktop, hub: hub)
            } else if failed {
                Text("Could not prepare sample")
            } else {
                ProgressView()
            }
        }
        .task {
            if ProcessInfo.processInfo.arguments.contains("-PasteFixture") {
                ChatFixture.seedClipboard()
            }
            do {
                let (invite, bridge) = try await DesktopBridge.layoutSample()
                hub.tab = screen == "workspace" ? .workspace : .chats
                desktop = ActiveDesktop(bridge: bridge, invite: invite, savedID: nil,
                                        name: "Studio Mac", controls: true)
            } catch { failed = true }
        }
    }
}
#endif
