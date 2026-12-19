import ConvokeDomain
import SwiftUI

struct ChatManagementView: View {
    let client: any DesktopManagement
    let chatID: String
    let onExpired: @MainActor () -> Void
    @State private var title = ""

    var body: some View {
        ManagementForm(client: client, onExpired: onExpired, load: {
            let state = try await client.desktopState(chatID: chatID, agentID: nil)
            guard state.detail.summary.id == chatID else { throw ConvokeError.incompatible }
            return state
        }) { state, monitor in
            Section("Chat") {
                Text(verbatim: state.detail.summary.title)
                LabeledContent("Status", value: state.detail.summary.status.replacingOccurrences(of: "_", with: " ").capitalized)
                if state.canWrite {
                    DisclosureGroup("Rename Chat") {
                        TextField("New name", text: $title)
                        if ManagementInput.title(title) == nil && !title.isEmpty {
                            Text("Use a name between 1 and 120 characters.")
                        }
                        Button("Save Name") {
                            guard let name = ManagementInput.title(title) else { return }
                            monitor.submit {
                                try await client.rename(chatID: chatID, title: name, operationID: UUID())
                                return "Chat renamed."
                            } accepted: { title = "" }
                        }
                        .disabled(ManagementInput.title(title) == nil || ManagementInput.title(title) == state.detail.summary.title)
                    }
                    if state.canOpen {
                        Button("Open on Desktop") {
                            monitor.submit {
                                try await client.open(chatID: chatID, operationID: UUID())
                                return "Desktop accepted the request to open this chat."
                            }
                        }
                    }
                } else {
                    Text("Read only. Controls are unavailable for this chat.")
                }
            }
            Section {
                if let model = state.model { LabeledContent("Model", value: model) }
                if state.canWrite && state.canChangeModel && state.detail.summary.status != "running" {
                    NavigationLink("Change Lead Model") {
                        ModelEditor(client: client, chatID: chatID, draft: .constant(nil), onExpired: onExpired)
                    }
                } else {
                    Text("Model changes require an idle chat with desktop permission.")
                }
                if let update = state.detail.pendingUpdate, !update.isEmpty { Text(verbatim: update) }
                if let pending = state.detail.pendingText, !pending.isEmpty { Text(verbatim: pending) }
            } header: {
                Text("Lead agent")
            } footer: {
                Text("Use Chats to send messages, answer questions, review approvals or stop an eligible run.")
            }
            Section {
                if state.detail.agents.isEmpty { Text("No workers in this chat.") }
                ForEach(state.detail.agents) { agent in
                    NavigationLink {
                        WorkerView(client: client, chatID: chatID, agentID: agent.id, onExpired: onExpired)
                    } label: {
                        LabeledContent(agent.name, value: agent.state.replacingOccurrences(of: "_", with: " ").capitalized)
                    }
                }
            } header: {
                Text("Workers")
            } footer: {
                Text("Creating, configuring, stopping or removing individual workers is unavailable from the phone.")
            }
            QueueSection(client: client, chatID: chatID, state: state, monitor: monitor)
            AccessSection(client: client, chatID: chatID, state: state, monitor: monitor)
        }
        .navigationTitle("Manage Chat")
    }
}

private extension AccessMode {
    var label: String {
        switch self {
        case .ask: "Ask for approval"
        case .auto: "Approve for me"
        case .full: "Full access"
        }
    }

    var warning: String {
        switch self {
        case .ask: "The agent can read files and take screenshots. Other actions may require approval."
        case .auto: "Routine actions may run without asking, including eligible pending requests."
        case .full: "All pending actions can run immediately. The agent can run tools and install integrations without asking."
        }
    }
}

private struct AccessSection: View {
    let client: any DesktopManagement
    let chatID: String
    let state: DesktopState
    let monitor: ManagementMonitor<DesktopState>
    private struct Request: Identifiable {
        let id = UUID()
        let mode: AccessMode
        let runID: String
    }
    @State private var request: Request?

    var body: some View {
        Section("Computer access") {
            if let mode = state.accessMode {
                LabeledContent("Current mode", value: mode.label)
            }
            if state.canWrite, let runID = state.accessRunID, isRemoteID(runID), state.accessMode != nil {
                ForEach(AccessMode.allCases, id: \.rawValue) { mode in
                    if state.permits(mode, runID: runID) {
                        Button(mode.label) { request = Request(mode: mode, runID: runID) }
                    }
                }
            } else {
                Text("Changes require an active run and desktop permission for this chat.")
            }
        }
        .alert(item: $request) { target in
            Alert(title: Text("Change access for this run?"), message: Text(target.mode.warning),
                  primaryButton: .destructive(Text(target.mode.label)) {
                      guard monitor.value?.permits(target.mode, runID: target.runID) == true else {
                          monitor.notice = "Run or access changed. Review the current settings."
                          return
                      }
                      monitor.submit {
                          try await client.changeAccess(chatID: chatID, runID: target.runID,
                                                        mode: target.mode, operationID: UUID())
                          return "Desktop updated access for this run."
                      }
                  }, secondaryButton: .cancel())
        }
    }
}
