import ConvokeRemote
import SwiftUI

struct PairedDesktop: View {
    let session: DesktopBridge
    let controls: Bool
    let ended: (_ expired: Bool) -> Void

    @Environment(\.scenePhase) private var phase
    @State private var checking = false
    @State private var failure: String?
    @State private var lastCheck: Date?
    @State private var retry = 0
    @State private var confirmingDisconnect = false

    var body: some View {
        Section("Paired desktop") {
            Text(verbatim: session.origin.absoluteString)
            LabeledContent("Connection", value: session.isLAN ? "Local network" : (session.origin.host?.hasSuffix(".ts.net") == true ? "Tailscale HTTPS" : "Cloudflare HTTPS"))
            LabeledContent("Access", value: controls ? "Controls enabled" : "Read only")
            if checking {
                ProgressView("Checking connection…")
            } else if let failure {
                Text(failure)
                Button("Reconnect") { retry += 1 }
            } else if let lastCheck {
                LabeledContent("Connected") { Text(lastCheck, style: .time) }
                Button("Check Connection") { retry += 1 }
            }
        }
        .task(id: phase == .active ? retry : nil) {
            guard phase == .active else { return }
            await check()
        }

        Section {
            Button("Disconnect", role: .destructive) { confirmingDisconnect = true }
                .confirmationDialog("Forget this desktop on this device?", isPresented: $confirmingDisconnect,
                                    titleVisibility: .visible) {
                    Button("Disconnect", role: .destructive) {
                        ended(false)
                        Task { try? await session.disconnect() }
                    }
                } message: {
                    Text("You’ll need to scan or paste a current link to reconnect. Phone access stays on at the desktop.")
                }
        } footer: {
            Text("Disconnect to switch desktops. To revoke the link for everyone, turn off phone access in Convoke’s Remote Control settings on the desktop. For a chat link, disable it in the chat’s Remote Control panel.")
        }
    }

    // Check only the paired origin, never replay a command or migrate a tunnel.
    private func check() async {
        checking = true
        defer { checking = false }
        do {
            _ = try await session.listChats()
            guard !Task.isCancelled else { return }
            lastCheck = .now
            failure = nil
        } catch {
            let capabilities = await session.capabilities
            if !capabilities.supports(.listChats) {
                ended(true)
            } else if !Task.isCancelled {
                failure = PairingFlow.message(for: error, isLAN: session.isLAN)
            }
        }
    }
}
