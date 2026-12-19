import SwiftUI
import ConvokeDomain

struct WorkerView: View {
    let client: any DesktopManagement
    let chatID: String
    let agentID: String
    let onExpired: @MainActor () -> Void
    @State private var draft = ""

    var body: some View {
        ManagementForm(client: client, onExpired: onExpired, load: {
            try await client.desktopState(chatID: chatID, agentID: agentID)
        }) { state, monitor in
            if let worker = state.worker, worker.id == agentID, state.detail.summary.id == chatID {
                Section("Assignment") {
                    Text(verbatim: worker.assignment)
                    if let model = worker.model { Text(verbatim: model) }
                    if let activity = worker.activity { Text(verbatim: activity) }
                    if let update = worker.update { Text(verbatim: update) }
                }
                Section("Messages") {
                    ForEach(worker.messages) { message in
                        VStack(alignment: .leading) {
                            Text(message.role == .user ? "You" : "Worker").font(.caption)
                            Text(verbatim: message.text).textSelection(.enabled)
                            if !message.fileNames.isEmpty {
                                Text(verbatim: message.fileNames.joined(separator: ", "))
                            }
                        }.accessibilityElement(children: .combine)
                    }
                    if !worker.text.isEmpty && worker.messages.last?.text != worker.text {
                        Text(verbatim: worker.text).textSelection(.enabled)
                    } else if worker.messages.isEmpty { Text("No messages yet.") }
                }
                if state.canMessage(agentID) {
                    Section {
                        TextField("Message worker", text: $draft, axis: .vertical)
                        Button("Send to Worker") {
                            let text = draft
                            monitor.submit {
                                try await client.sendToAgent(text, chatID: chatID, agentID: agentID, operationID: UUID())
                                return "Desktop accepted your message."
                            } accepted: { draft = "" }
                        }.disabled(!ManagementInput.validMessage(draft))
                    }
                }
            } else { Text("Worker unavailable.") }
        }
        .privacySensitive()
        .navigationTitle("Worker")
    }
}
