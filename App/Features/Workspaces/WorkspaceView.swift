import ConvokeDomain
import SwiftUI

struct WorkspaceView: View {
    let client: any DesktopManagement
    let onExpired: @MainActor () -> Void

    var body: some View {
        ManagementForm(client: client, onExpired: onExpired, load: { try await client.workspace() }) { state, _ in
            Section(state.isWorkspace ? "Shared workspace" : "Shared chats only") {
                if state.canCreateChat {
                    NavigationLink("New Chat") {
                        NewChatView(client: client, onExpired: onExpired)
                    }
                } else if !state.isWorkspace {
                    Text("Share a workspace from the desktop to create chats or open them on the desktop.")
                } else {
                    Text("Read only. Chat creation requires desktop controls.")
                }
            }
            Section("Manage chats and agents") {
                if state.chats.isEmpty { Text("No shared chats.") }
                ForEach(state.chats) { chat in
                    NavigationLink {
                        ChatManagementView(client: client, chatID: chat.id, onExpired: onExpired)
                    } label: {
                        VStack(alignment: .leading) {
                            Text(verbatim: chat.title)
                            Text(chat.status.replacingOccurrences(of: "_", with: " ").capitalized)
                                .font(.subheadline).foregroundStyle(.secondary)
                        }
                    }
                }
            }
            if state.isWorkspace {
                Section {
                    if state.projects.isEmpty { Text("No projects available.") }
                    ForEach(state.projects) { project in Text(verbatim: project.name) }
                } header: {
                    Text("Projects for new chats")
                } footer: {
                    Text("Manage projects on your desktop. Existing chats don’t include project information.")
                }
            }
        }
        .navigationTitle("Workspace")
    }
}

private struct NewChatView: View {
    let client: any DesktopManagement
    let onExpired: @MainActor () -> Void
    @State private var projectID: String?
    @State private var selection: ModelSelection?
    @State private var draft = ""

    var body: some View {
        ManagementForm(client: client, onExpired: onExpired, load: { try await client.workspace() }) { state, monitor in
            if state.canCreateChat {
                Section {
                    Picker("Project", selection: $projectID) {
                        Text("No project").tag(nil as String?)
                        ForEach(state.projects) { Text(verbatim: $0.name).tag(Optional($0.id)) }
                        if let projectID, !state.hasProject(projectID) {
                            Text("Unavailable").tag(Optional(projectID))
                        }
                    }
                    if !state.hasProject(projectID) {
                        Text("This project is no longer available. Choose another project.")
                    }
                    NavigationLink {
                        ModelEditor(client: client, chatID: nil, draft: $selection, onExpired: onExpired)
                    } label: {
                        LabeledContent("Model", value: selection.map {
                            [$0.provider, $0.model, $0.reasoningMode].compactMap { $0 }.joined(separator: " · ")
                        } ?? "Desktop default")
                    }
                    if selection != nil { Button("Use Desktop Default") { selection = nil } }
                }
                Section {
                    TextField("First message", text: $draft, axis: .vertical)
                        .accessibilityLabel("First message")
                    if draft.utf16.count > 20_000 { Text("Shorten the message to 20,000 characters.") }
                } footer: {
                    Text("Sending opens this chat on the desktop and starts a run that may use paid credits.")
                }
                Button("Create Chat and Send") {
                    let (text, project, model) = (draft, projectID, selection)
                    monitor.submit {
                        _ = try await client.create(text, projectID: project, selection: model, operationID: UUID())
                        return "Chat created. Open Chats to follow the run."
                    } accepted: {
                        draft = ""
                    }
                }
                .disabled(!state.hasProject(projectID) || !ManagementInput.validMessage(draft))
            } else {
                Text("This connection can no longer create chats.")
            }
        }
        .navigationTitle("New Chat")
    }
}
