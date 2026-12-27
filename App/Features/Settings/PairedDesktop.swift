import SwiftUI

struct PairedDesktop: View {
    let session: ActiveDesktop
    let hub: DeviceHub
    var hasDrafts = false
    @State private var confirmControls = false
    @State private var confirmDisconnect = false
    @State private var showBrowser = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(session.controls ? "Desktop controls enabled" : "Read only",
                  systemImage: session.controls ? "keyboard" : "eye")
                .font(.subheadline)
                .foregroundStyle(ConvokeStyle.muted)
            if !session.invite.isLAN {
                if session.controls {
                    Button { showBrowser = true } label: {
                        actionLabel("Open browser tools", symbol: "safari")
                    }
                    .fullScreenCover(isPresented: $showBrowser) { browser }
                } else {
                    Button { confirmControls = true } label: {
                        actionLabel("Enable desktop controls", symbol: "display")
                    }
                    .confirmationDialog("Enable desktop controls?", isPresented: $confirmControls, titleVisibility: .visible) {
                        Button("Enable controls") { Task { await hub.enableRemote(session) } }
                    } message: {
                        if hasDrafts {
                            Text("Temporary drafts, attachments and answers are cleared when reconnecting. Controls allow messages and approvals within your desktop permissions. Messages may use paid credits.")
                        } else {
                            Text("Allow messages and approvals within your desktop permissions for this session. Messages may use paid credits.")
                        }
                    }
                }
            }
            Divider()
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) {
                    chats
                    Spacer(minLength: 0)
                    disconnect
                }
                VStack(alignment: .leading, spacing: 4) {
                    chats
                    disconnect
                }
            }
        }
        .disabled(hub.isBusy)
        .confirmationDialog("Disconnect from computer?", isPresented: $confirmDisconnect, titleVisibility: .visible) {
            Button("Disconnect", role: .destructive) { hub.disconnect(session) }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Saved computers keep text drafts and pause Outbox. Temporary drafts, attachments and answers are cleared. Unconfirmed messages may already have arrived.")
        }
    }

    private func actionLabel(_ title: LocalizedStringKey, symbol: String) -> some View {
        Label(title, systemImage: symbol)
            .font(.subheadline.weight(.medium))
            .frame(minHeight: 44)
            .contentShape(Rectangle())
    }

    private var chats: some View {
        Button { hub.tab = .chats } label: {
            actionLabel("View chats", symbol: "bubble.left.and.bubble.right")
                .foregroundStyle(ConvokeStyle.text)
        }
    }

    private var disconnect: some View {
        Button(role: .destructive) {
            if hasDrafts { confirmDisconnect = true }
            else { hub.disconnect(session) }
        } label: {
            Text("Disconnect")
                .font(.subheadline.weight(.medium))
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
    }

    private var browser: some View {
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
