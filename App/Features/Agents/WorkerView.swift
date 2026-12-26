import ConvokeDomain
import SwiftUI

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
                let agent = state.detail.agents.first { $0.id == agentID }

                ManagementPage {
                    if let agent {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(verbatim: agent.name)
                                .font(.largeTitle.weight(.semibold))
                                .accessibilityAddTraits(.isHeader)
                            ManagementStatus(status: agent.state)
                        }
                    }
                    ManagementSection(title: "Assignment") {
                        VStack(alignment: .leading, spacing: 10) {
                            if !worker.assignment.isEmpty {
                                Text(verbatim: worker.assignment)
                                    .textSelection(.enabled)
                            } else {
                                Text("No assignment details shared.")
                                    .font(.subheadline)
                                    .foregroundStyle(ConvokeStyle.muted)
                            }
                            if let model = worker.model {
                                Label {
                                    Text(verbatim: model)
                                } icon: {
                                    Image(systemName: "cpu")
                                }
                                .font(.subheadline)
                                .foregroundStyle(ConvokeStyle.muted)
                            }
                            if let activity = worker.activity {
                                Text(verbatim: activity).font(.subheadline).foregroundStyle(ConvokeStyle.muted)
                            }
                            if worker.blocks.isEmpty, let update = worker.update {
                                Text(verbatim: update).font(.subheadline).foregroundStyle(ConvokeStyle.muted)
                            }
                        }
                        .padding(14)
                    }

                    Text("Messages")
                        .font(.title3.weight(.semibold))
                        .accessibilityAddTraits(.isHeader)

                    ForEach(worker.messages) { message in
                        WorkerMessage(text: message.text, files: message.fileNames, fromUser: message.role == .user, blocks: message.blocks)
                    }
                    if !worker.blocks.isEmpty {
                        ReplyTimeline(blocks: worker.blocks).equatable()
                    } else if !worker.text.isEmpty && worker.messages.last?.text != worker.text {
                        WorkerMessage(text: worker.text, files: [], fromUser: false)
                    } else if worker.messages.isEmpty {
                        ManagementHint(title: "This worker’s messages will appear here.", icon: "bubble.left")
                    }
                }
                .safeAreaInset(edge: .bottom, spacing: 0) {
                    if state.canMessage(agentID) {
                        composer(monitor: monitor)
                    }
                }
            } else {
                ContentUnavailableView("Worker unavailable", systemImage: "person.crop.circle.badge.questionmark",
                                       description: Text("Check the worker list for this chat."))
            }
        }
        .privacySensitive()
        .navigationTitle("Worker")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func composer(monitor: ManagementMonitor<DesktopState>) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .bottom, spacing: 10) {
                TextField("Message worker", text: $draft, axis: .vertical)
                    .lineLimit(1...6)
                    .managementField()
                Button {
                    let text = draft
                    monitor.submit {
                        try await client.sendToAgent(text, chatID: chatID, agentID: agentID, operationID: UUID())
                        return "Desktop accepted your message."
                    } accepted: { draft = "" }
                } label: {
                    Image(systemName: "arrow.up")
                        .font(.body.weight(.semibold))
                        .frame(minWidth: 32, minHeight: 40)
                }
                .buttonStyle(.borderedProminent)
                .buttonBorderShape(.capsule)
                .disabled(!ManagementInput.validMessage(draft))
                .accessibilityLabel("Send to Worker")
            }
            if draft.utf16.count > 20_000 {
                Text("Shorten the message to 20,000 characters.")
                    .font(.footnote)
                    .foregroundStyle(ConvokeStyle.muted)
            }
        }
        .frame(maxWidth: 680)
        .padding(.horizontal, 20)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity)
        .background {
            ConvokeStyle.canvas.ignoresSafeArea(edges: .bottom)
        }
        .overlay(alignment: .top) { Divider().allowsHitTesting(false) }
    }
}

private struct WorkerMessage: View {
    let text: String
    let files: [String]
    let fromUser: Bool
    var blocks: [ReplyBlock] = []

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(fromUser ? "You" : "Worker")
                .font(.caption.weight(.semibold))
                .foregroundStyle(ConvokeStyle.muted)
            if !blocks.isEmpty {
                ReplyTimeline(blocks: blocks).equatable()
            } else if !fromUser {
                ChatResponseText(source: text).equatable()
            } else {
                Text(verbatim: text).textSelection(.enabled)
            }
            if !files.isEmpty {
                Label {
                    Text(verbatim: files.joined(separator: ", "))
                } icon: {
                    Image(systemName: "paperclip")
                }
                .font(.footnote)
                .foregroundStyle(ConvokeStyle.muted)
            }
        }
        .accessibilityElement(children: .contain)
        .padding(fromUser ? 13 : 0)
        .background {
            if fromUser {
                RoundedRectangle(cornerRadius: 16).fill(ConvokeStyle.raised)
            }
        }
        .padding(.leading, fromUser ? 28 : 0)
        .frame(maxWidth: .infinity, alignment: fromUser ? .trailing : .leading)
    }
}
