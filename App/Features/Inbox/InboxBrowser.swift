import ConvokeDomain
import SwiftUI

/// Keep each target attached to the desktop that authenticated it. Two computers
/// can share an ID after a project or history import.
struct InboxBrowser: View {
    let hub: DeviceHub
    var session: ChatSession? = nil
    var hasNewDraft = false
    var select: ((ChatSummary) -> Void)? = nil
    @Environment(\.scenePhase) private var phase
    @State private var target: InboxItem?
    @State private var refreshing = false
    @State private var error: String?

    private var items: [InboxItem] {
        var computers = hub.devices.map { ($0.id, $0.name) }
        if let current = hub.session, current.savedID == nil {
            computers.insert((current.id, current.name), at: 0)
        }
        return computers.flatMap { id, name in
            let source = id == hub.session?.inboxID ? session : nil
            return (hub.inboxRows[id] ?? []).map { row in
                InboxItem(deviceID: id, deviceName: name, chat: row,
                          needsApproval: source?.awaitingApproval(row) == true,
                          unsent: source?.hasDraft(row.id) == true,
                          uncertain: source?.uncertain[row.id] != nil, sidebarStatus: row.sidebarStatus)
            }
        }
    }

    private var notice: String? {
        if let error { return error }
        if let notice = hub.inboxNotice { return notice }
        let unavailable = hub.devices.filter {
            $0.id != hub.session?.savedID && !hub.hiddenFromInbox.contains($0.id) && hub.inboxRows[$0.id] == nil
        }
        guard !unavailable.isEmpty, !refreshing else { return nil }
        return "Some computers are unavailable. Check Devices or pull down to refresh."
    }

    var body: some View {
        AgentInbox(items: items, loading: refreshing, notice: notice, refresh: { await refresh() }) { item in
            if item.deviceID == hub.session?.inboxID, let select {
                select(item.chat)
            } else {
                target = item
            }
        }
        .disabled(hub.isBusy)
        .overlay {
            if hub.isBusy {
                VStack(spacing: 12) {
                    ProgressView("Connecting…")
                    Button("Cancel") { hub.cancelOpening() }.frame(minHeight: 44)
                }
                .padding(20).background(.regularMaterial, in: RoundedRectangle(cornerRadius: 20))
            }
        }
        .confirmationDialog("Open this chat?", isPresented: Binding(
            get: { target != nil }, set: { if !$0 { target = nil } }
        ), titleVisibility: .visible, presenting: target) { item in
            Button("View only") { connect(item, controls: false) }
            Button("Allow remote controls") { connect(item, controls: true) }
            Button("Cancel", role: .cancel) {}
        } message: { item in
            if session?.hasUnsent == true || hasNewDraft {
                Text("Saved computers keep text drafts and pause Outbox. Temporary drafts, attachments and answers are cleared. Controls allow messages, approvals and stopping agents on \(item.deviceName). Messages may use paid credits.")
            } else {
                Text("Open on \(item.deviceName). Remote controls allow messages, approvals and stopping agents within your desktop permissions. Messages may use paid credits.")
            }
        }
        .task(id: "\(phase == .active)-\(hub.networkRevision)") {
            guard phase == .active else { return }
            while !Task.isCancelled {
                await refresh()
                do { try await Task.sleep(for: .seconds(15)) } catch { return }
            }
        }
    }

    private func connect(_ item: InboxItem, controls: Bool) {
        guard let device = hub.devices.first(where: { $0.id == item.deviceID }),
              hub.inboxRows[item.deviceID]?.contains(where: { $0.id == item.chat.id }) == true else {
            error = "This chat is no longer available. Pull down to refresh."
            return
        }
        Task {
            await hub.open(device, controls: controls, chatID: item.chat.id)
            error = hub.notice
        }
    }

    private func refresh() async {
        guard phase == .active, !refreshing, !hub.isBusy else { return }
        refreshing = true
        error = nil
        defer { refreshing = false }
        await hub.refresh(inbox: true)
    }
}
