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
            do {
                let (invite, bridge) = try await DesktopBridge.layoutSample()
                let sample = ActiveDesktop(bridge: bridge, invite: invite, savedID: nil,
                                           name: "Studio Mac", controls: true)
                hub.preview(sample)
                hub.tab = screen == "workspace" ? .workspace : screen == "inbox" ? .inbox : .chats
                desktop = sample
            } catch { failed = true }
        }
    }
}
#endif
