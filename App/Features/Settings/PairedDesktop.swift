import SwiftUI

struct PairedDesktop: View {
    let session: ActiveDesktop
    let hub: DeviceHub
    @State private var confirmControls = false
    @State private var showBrowser = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label("Current session", systemImage: "link").font(.caption.weight(.semibold))
                .foregroundStyle(ConvokeStyle.muted)
            Text(verbatim: hub.devices.first { $0.id == session.savedID }?.name ?? session.name)
                .font(.headline).privacySensitive()
            Text(session.controls ? "Desktop controls enabled" : "Read only")
                .font(.subheadline).foregroundStyle(ConvokeStyle.muted)
            if !session.invite.isLAN && !session.controls {
                Button("Enable desktop controls", systemImage: "display") { confirmControls = true }
                    .frame(minHeight: 44).disabled(hub.isBusy)
                    .confirmationDialog("Enable desktop controls?", isPresented: $confirmControls, titleVisibility: .visible) {
                        Button("Enable controls") { Task { await hub.enableRemote(session) } }
                    } message: {
                        Text("Allow messages and approvals within your desktop permissions for this session. Messages may use paid credits.")
                    }
            }
            if session.controls && !session.invite.isLAN {
                Button("Open browser tools", systemImage: "safari") { showBrowser = true }
                    .font(.subheadline)
                    .frame(minHeight: 44)
                    .fullScreenCover(isPresented: $showBrowser) {
                        NavigationStack {
                            FullRemote(session: session) { expired in
                                showBrowser = false
                                hub.disconnect(session, expired: expired)
                            }
                            .navigationBarTitleDisplayMode(.inline)
                            .toolbar {
                                ToolbarItem(placement: .confirmationAction) {
                                    Button("Done") { showBrowser = false }
                                }
                            }
                        }
                    }
            }
            HStack {
                Button("View chats") {
                    hub.tab = .chats
                }.foregroundStyle(ConvokeStyle.accent)
                Spacer()
                Button("Disconnect") { hub.disconnect(session) }
            }
            .font(.subheadline.weight(.semibold))
            .frame(minHeight: 44)
        }
        .padding(16)
        .background(ConvokeStyle.raised, in: RoundedRectangle(cornerRadius: 20))
    }
}
