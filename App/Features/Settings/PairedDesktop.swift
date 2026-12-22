import SwiftUI

struct PairedDesktop: View {
    let session: ActiveDesktop
    let hub: DeviceHub
    @State private var confirmControls = false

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
                    .confirmationDialog("Open the full Remote?", isPresented: $confirmControls, titleVisibility: .visible) {
                        Button("Open Remote") { Task { await hub.enableRemote(session) } }
                    } message: {
                        Text("Allow messages and approvals within your desktop permissions for this session. Messages may use paid credits.")
                    }
            }
            HStack {
                Button(session.controls ? "Return to Remote" : "View chats") {
                    hub.tab = session.controls ? .remote : .chats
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
