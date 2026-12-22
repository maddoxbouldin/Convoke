import ConvokeDomain
import SwiftUI

struct QueueSection: View {
    let client: any DesktopManagement
    let chatID: String
    let state: DesktopState
    let monitor: ManagementMonitor<DesktopState>

    var body: some View {
        ManagementSection(title: "Queue") {
            if state.queuePaused {
                ManagementHint(title: "Paused on desktop", icon: "pause.circle")
            }
            if state.queue.isEmpty {
                ManagementHint(title: "Queued messages will appear here when they’re waiting to run.", icon: "list.bullet")
            }
            ForEach(state.queue) { item in
                if state.queuePaused || item.id != state.queue.first?.id { Divider().padding(.leading, 14) }
                QueueRow(item: item, state: state) { change in
                    guard monitor.value?.permits(change, for: item) == true else { return }
                    monitor.submit {
                        try await client.changeQueue(chatID: chatID, item: item, action: change)
                        return "Desktop accepted the queue change."
                    }
                }
                .id(item.version)
            }
        }
    }
}

private struct QueueRow: View {
    let item: QueueItem
    let state: DesktopState
    let submit: (QueueChange) -> Void
    @State private var draft = ""
    @State private var editing = false
    @State private var removing = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                Group {
                    if editing && state.permits(.remove, for: item) {
                        TextField("Queued message", text: $draft, axis: .vertical)
                            .lineLimit(3...8)
                            .managementField()
                    } else {
                        Text(verbatim: item.text).textSelection(.enabled)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if state.permits(.remove, for: item) {
                    actions
                }
            }
            if !item.fileNames.isEmpty {
                Label {
                    Text(verbatim: item.fileNames.joined(separator: ", "))
                } icon: {
                    Image(systemName: "paperclip")
                }
                .font(.subheadline)
                Text("Manage attachments on desktop.")
                    .font(.footnote)
                    .foregroundStyle(ConvokeStyle.muted)
            } else if item.steering {
                Label("Steering in progress", systemImage: "arrow.turn.up.right")
                    .font(.subheadline)
                    .foregroundStyle(ConvokeStyle.muted)
            } else if editing && state.permits(.remove, for: item) {
                if draft.utf16.count > 20_000 {
                    Text("Shorten the message to 20,000 characters.")
                        .font(.footnote)
                        .foregroundStyle(ConvokeStyle.muted)
                }
                Button("Save Changes") { submit(.edit(draft)) }
                    .buttonStyle(.borderedProminent)
                    .frame(minHeight: 44, alignment: .leading)
                    .disabled(!state.permits(.edit(draft), for: item))
                Button("Cancel", role: .cancel) { editing = false }
                    .frame(minHeight: 44, alignment: .leading)
            }
        }
        .padding(14)
        .confirmationDialog("Remove this message?", isPresented: $removing, titleVisibility: .visible) {
            Button("Remove", role: .destructive) { submit(.remove) }
        }
        .privacySensitive()
    }

    private var actions: some View {
        Menu {
            Button("Edit Queued Message", systemImage: "pencil") {
                if !editing { draft = item.text }
                editing = true
            }
            if state.permits(.steer, for: item) {
                Button("Steer Current Run", systemImage: "arrow.turn.up.right") { submit(.steer) }
            }
            Button(role: .destructive) {
                removing = true
            } label: {
                Label("Remove from Queue", systemImage: "trash")
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.body.weight(.semibold))
                .foregroundStyle(ConvokeStyle.accent)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
                .accessibilityLabel("Queue actions")
        }
    }
}
