import ConvokeDomain
import SwiftUI

struct ChatManagementView: View {
    let client: any DesktopManagement
    let chatID: String
    let onExpired: @MainActor () -> Void
    @State private var title = ""
    @State private var renaming = false

    private enum ScrollTarget: Hashable { case overview }

    var body: some View {
        ManagementForm(client: client, onExpired: onExpired, load: {
            let state = try await client.desktopState(chatID: chatID, agentID: nil)
            guard state.detail.summary.id == chatID else { throw ConvokeError.incompatible }
            return state
        }) { state, monitor in
            ScrollViewReader { scroll in
                ManagementPage {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(verbatim: state.detail.summary.title)
                            .font(.largeTitle.weight(.semibold))
                            .accessibilityAddTraits(.isHeader)
                        ManagementStatus(status: state.detail.summary.status)
                        if !state.canWrite {
                            Label("Read only", systemImage: "lock")
                                .font(.subheadline)
                                .foregroundStyle(ConvokeStyle.muted)
                        }
                    }
                    .id(ScrollTarget.overview)

                    if state.canWrite && renaming {
                        renameSection(state, monitor: monitor)
                    }

                    ManagementSection(title: "Lead agent") {
                        if let model = state.model {
                            ManagementRow(title: Text("Current model"), detail: Text(verbatim: model), icon: "cpu")
                        }
                        if state.canWrite && state.canChangeModel && state.detail.summary.status != "running" {
                            if state.model != nil { Divider().padding(.leading, 55) }
                            NavigationLink {
                                ModelEditor(client: client, chatID: chatID, draft: .constant(nil), onExpired: onExpired)
                            } label: {
                                ManagementRow(title: Text("Change Lead Model"), icon: "slider.horizontal.3", destination: true)
                            }
                            .buttonStyle(.plain)
                        } else {
                            ManagementHint(title: "To change the model, wait for the lead to finish and check desktop permissions.")
                        }
                        if !state.detail.pendingBlocks.isEmpty {
                            ReplyTimeline(blocks: state.detail.pendingBlocks).equatable().padding(14)
                        } else if let update = state.detail.pendingUpdate, !update.isEmpty {
                            Text(verbatim: update)
                                .font(.subheadline)
                                .foregroundStyle(ConvokeStyle.muted)
                                .padding(14)
                        }
                        if state.detail.pendingBlocks.isEmpty, let pending = state.detail.pendingText, !pending.isEmpty {
                            Text(verbatim: pending).textSelection(.enabled).padding(14)
                        }
                    }

                    ManagementSection(title: "Workers") {
                        if state.detail.agents.isEmpty {
                            ManagementHint(title: "Workers will appear here when this chat assigns them work.", icon: "person.2")
                        }
                        ForEach(state.detail.agents) { agent in
                            if agent.id != state.detail.agents.first?.id { Divider().padding(.leading, 55) }
                            NavigationLink {
                                WorkerView(client: client, chatID: chatID, agentID: agent.id, onExpired: onExpired)
                            } label: {
                                ManagementRow(title: Text(verbatim: agent.name),
                                              detail: Text(verbatim: managementStatusText(agent.state)),
                                              icon: "person", destination: true)
                            }
                            .buttonStyle(.plain)
                        }
                    }

                    QueueSection(client: client, chatID: chatID, state: state, monitor: monitor)
                    AccessSection(client: client, chatID: chatID, state: state, monitor: monitor)
                }
                .toolbar {
                    if state.canWrite {
                        ToolbarItem(placement: .topBarTrailing) {
                            Menu {
                                Button("Rename Chat", systemImage: "pencil") {
                                    title = state.detail.summary.title
                                    renaming = true
                                    scroll.scrollTo(ScrollTarget.overview, anchor: .top)
                                }
                                if state.canOpen {
                                    Button("Open on Desktop", systemImage: "desktopcomputer") {
                                        monitor.submit {
                                            try await client.open(chatID: chatID, operationID: UUID())
                                            return "Desktop accepted the request to open this chat."
                                        }
                                    }
                                }
                            } label: {
                                Image(systemName: "ellipsis.circle")
                                    .accessibilityLabel("Chat actions")
                            }
                            .disabled(!monitor.ready)
                        }
                    }
                }
            }
        }
        .navigationTitle("Manage Chat")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func renameSection(_ state: DesktopState, monitor: ManagementMonitor<DesktopState>) -> some View {
        ManagementSection(title: "Rename chat") {
            VStack(alignment: .leading, spacing: 10) {
                TextField("New name", text: $title)
                    .managementField()
                if ManagementInput.title(title) == nil && !title.isEmpty {
                    Text("Use a name between 1 and 120 characters.")
                        .font(.footnote)
                        .foregroundStyle(ConvokeStyle.muted)
                }
                Button("Save Name") {
                    guard let name = ManagementInput.title(title) else { return }
                    monitor.submit {
                        try await client.rename(chatID: chatID, title: name, operationID: UUID())
                        return "Chat renamed."
                    } accepted: {
                        renaming = false
                        title = ""
                    }
                }
                .buttonStyle(.borderedProminent)
                .frame(minHeight: 44, alignment: .leading)
                .disabled(ManagementInput.title(title) == nil || ManagementInput.title(title) == state.detail.summary.title)

                Button("Cancel", role: .cancel) { renaming = false }
                    .frame(minHeight: 44, alignment: .leading)
            }
            .padding(14)
        }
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

struct AccessSection: View {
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
        ManagementSection(title: "Computer access") {
            if let mode = state.accessMode {
                ManagementRow(title: Text("Current mode"), detail: Text(mode.label), icon: "lock.shield")
            }
            if state.canWrite, let runID = state.accessRunID, isRemoteID(runID), state.accessMode != nil {
                Divider().padding(.leading, 55)
                Menu {
                    ForEach(AccessMode.allCases, id: \.rawValue) { mode in
                        if state.permits(mode, runID: runID) {
                            Button(mode.label) { request = Request(mode: mode, runID: runID) }
                        }
                    }
                } label: {
                    ManagementRow(title: Text("Change Run Access"), icon: "slider.horizontal.3")
                }
                .buttonStyle(.plain)
            } else {
                ManagementHint(title: "Changing access requires an active run and desktop permission for this chat.")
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
