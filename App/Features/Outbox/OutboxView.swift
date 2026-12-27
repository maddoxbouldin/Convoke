import SwiftUI

struct OutboxMonitor: ViewModifier {
    let session: ChatSession
    let newDraft: NewChatDraft
    let desktop: ActiveDesktop
    let hub: DeviceHub
    @Environment(\.scenePhase) private var phase

    func body(content: Content) -> some View {
        content
            .onAppear { session.restoreDrafts(newDraft) }
            .onDisappear { session.saveNow() }
            .onChange(of: phase) { _, state in
                if state != .active { session.saveNow() }
            }
            .task(id: phase == .active && session.outboxCount > 0 && desktop.controls) {
                guard desktop.controls, phase == .active else { return }
                while !Task.isCancelled && session.outboxCount > 0 {
                    await session.drainOutbox {
                        !hub.isBusy && hub.session?.id == desktop.id && phase == .active
                    }
                    do { try await Task.sleep(for: .seconds(4)) } catch { return }
                }
            }
    }
}

struct OutboxView: View {
    let session: ChatSession
    @Environment(\.dismiss) private var dismiss
    @State private var resume: PhoneOutbox.Item?
    @State private var discard: PhoneOutbox.Item?

    var body: some View {
        NavigationStack {
            List {
                if session.storageWarning {
                    Label("Couldn’t save drafts on this iPhone. Keep this session open.", systemImage: "exclamationmark.triangle")
                        .foregroundStyle(ConvokeStyle.attention)
                }
                if session.outboxCount == 0 {
                    ContentUnavailableView("Outbox is empty", systemImage: "tray",
                        description: Text("Messages you queue while offline will appear here."))
                        .listRowBackground(Color.clear)
                } else {
                    Section {
                        ForEach(session.outbox.items) { item in row(item) }
                    } footer: {
                        Text("Waiting messages send in order within each chat when this connection returns and Convoke is open. Reopening a saved computer pauses them for review. Sending can use paid credits.")
                    }
                }
            }
            .navigationTitle("Outbox")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .confirmationDialog("Resume sending?", isPresented: Binding(
                get: { resume != nil }, set: { if !$0 { resume = nil } }
            ), titleVisibility: .visible, presenting: resume) { item in
                Button("Resume") { session.changeOutbox(item, resume: true) }
                Button("Cancel", role: .cancel) {}
            } message: { item in
                Text("Send this message to “\(session.outboxTitle(item.chatID))” when available? This may use paid credits.")
            }
            .confirmationDialog("Remove from Outbox?", isPresented: Binding(
                get: { discard != nil }, set: { if !$0 { discard = nil } }
            ), titleVisibility: .visible, presenting: discard) { item in
                Button("Remove", role: .destructive) { session.changeOutbox(item, resume: false) }
                Button("Cancel", role: .cancel) {}
            } message: { _ in
                Text("Removing this message allows the next waiting message in this chat to send. Work already accepted by your computer will continue.")
            }
        }
    }

    private func row(_ item: PhoneOutbox.Item) -> some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack {
                Text(verbatim: session.outboxTitle(item.chatID))
                    .font(.headline).lineLimit(2)
                Spacer(minLength: 4)
                Text(item.created, style: .relative).font(.caption).foregroundStyle(.secondary)
            }
            Text(verbatim: item.text).font(.body).textSelection(.enabled)
            Group {
                switch item.status {
                case .waiting:
                    Label("Sends on reconnect", systemImage: "clock")
                case .held:
                    Label("Paused · Review before resuming", systemImage: "pause.circle")
                case .sending:
                    ProgressView("Sending…")
                case .uncertain:
                    Label("Delivery unconfirmed. Check the chat before removing this message. It won’t send again.", systemImage: "exclamationmark.circle")
                }
            }
            .font(.subheadline)
            .foregroundStyle(item.status == .uncertain ? ConvokeStyle.attention : ConvokeStyle.muted)
            if item.status != .sending {
                HStack {
                    if item.status == .held {
                        Button("Resume") { resume = item }.frame(minHeight: 44)
                        Spacer()
                    }
                    Button(role: .destructive) { discard = item } label: {
                        Text(item.status == .uncertain ? "Remove" : "Cancel send")
                            .frame(minHeight: 44)
                    }
                }
                .buttonStyle(.borderless)
            }
        }
        .privacySensitive()
    }
}

struct OfflineComposer: View {
    let session: ChatSession
    let chatID: String
    let focused: FocusState<Bool>.Binding
    @State private var proposed: String?

    var body: some View {
        let text = Binding(get: { session.draft(in: chatID) },
                           set: { session.editOffline($0, in: chatID) })
        VStack(alignment: .leading, spacing: 5) {
            if session.outbox.full {
                Text("Outbox is full. Review saved messages to make space.").font(.footnote)
            } else if text.wrappedValue.utf16.count > 20_000 {
                Text("Shorten the message to 20,000 characters.").font(.footnote)
            }
            HStack {
                TextField("Message offline", text: text, axis: .vertical)
                    .lineLimit(1...5)
                    .foregroundStyle(ConvokeStyle.text)
                    .focused(focused)
                    .privacySensitive()
                Button {
                    focused.wrappedValue = false
                    proposed = text.wrappedValue
                } label: {
                    Image(systemName: "tray.and.arrow.up.fill")
                        .font(.title3).frame(width: 44, height: 44)
                }
                .accessibilityLabel("Send on reconnect")
                .disabled(!ManagementInput.validMessage(text.wrappedValue) || session.outbox.full)
            }
            .padding(.leading, 16).padding(.trailing, 5).padding(.vertical, 4)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 24))
        }
        .confirmationDialog("Send on reconnect?", isPresented: Binding(
            get: { proposed != nil }, set: { if !$0 { proposed = nil } }
        ), titleVisibility: .visible, presenting: proposed) { message in
            Button("Send on reconnect") { session.queueOffline(message, in: chatID) }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("Send to “\(session.outboxTitle(chatID))” when Convoke reconnects. This may use paid credits. You can cancel in Outbox.")
        }
    }
}
