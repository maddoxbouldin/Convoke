import SwiftUI
import ConvokeDomain

struct QueueSection: View {
    let client: any DesktopManagement
    let chatID: String
    let state: DesktopState
    let monitor: ManagementMonitor<DesktopState>

    var body: some View {
        Section(state.queuePaused ? "Queue paused on desktop" : "Queue") {
            if state.queue.isEmpty { Text("No queued messages.") }
            ForEach(state.queue) { item in
                QueueRow(item: item, state: state) { change in
                    guard state.permits(change, for: item) else { return }
                    monitor.submit {
                        try await client.changeQueue(chatID: chatID, item: item, action: change)
                        return "Desktop accepted the queue change."
                    }
                }.id(item.version)
            }
        }
    }
}

private struct QueueRow: View {
    let item: QueueItem
    let state: DesktopState
    let submit: (QueueChange) -> Void
    @State private var draft = ""
    @State private var removing = false

    var body: some View {
        VStack(alignment: .leading) {
            Text(verbatim: item.text)
            if !item.fileNames.isEmpty {
                Text(verbatim: item.fileNames.joined(separator: ", "))
                Text("Manage attachments on desktop.").font(.footnote)
            } else if item.steering {
                Text("Steering in progress").font(.footnote)
            } else if state.permits(.remove, for: item) {
                DisclosureGroup("Edit queued message") {
                    TextField("Message", text: $draft, axis: .vertical)
                    Button("Save Changes") { submit(.edit(draft)) }
                        .disabled(!state.permits(.edit(draft), for: item))
                }.onAppear { draft = item.text }
                if state.permits(.steer, for: item) {
                    Button("Steer Current Run") { submit(.steer) }
                }
                Button("Remove from Queue", role: .destructive) { removing = true }
                    .confirmationDialog("Remove this message?", isPresented: $removing, titleVisibility: .visible) {
                        Button("Remove", role: .destructive) { submit(.remove) }
                    }
            }
        }
        .buttonStyle(.borderless)
        .privacySensitive()
    }
}
