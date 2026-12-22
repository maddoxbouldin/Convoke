import ConvokeDomain
import SwiftUI

struct WorkspaceView: View {
    let client: any DesktopManagement
    let onExpired: @MainActor () -> Void
    @State private var query = ""

    var body: some View {
        ManagementForm(client: client, onExpired: onExpired, load: { try await client.workspace() }) { state, _ in
            let search = query.trimmingCharacters(in: .whitespacesAndNewlines)
            let chats = search.isEmpty ? state.chats : state.chats.filter {
                $0.title.localizedStandardContains(search)
            }

            ManagementPage {
                if search.isEmpty {
                    if state.canCreateChat {
                        NavigationLink {
                            NewChatView(client: client, onExpired: onExpired)
                        } label: {
                            Label("New Chat", systemImage: "square.and.pencil")
                                .font(.body.weight(.semibold))
                                .padding(.vertical, 7)
                                .frame(maxWidth: .infinity, minHeight: 44)
                        }
                        .buttonStyle(.borderedProminent)
                    } else if !state.isWorkspace {
                        ManagementHint(
                            title: "To create chats or open them on your computer, share a workspace from Convoke on your computer.",
                            icon: "folder"
                        )
                    } else {
                        ManagementHint(title: "Enable desktop controls to start a new chat.", icon: "lock")
                    }
                }

                if chats.isEmpty && !search.isEmpty {
                    ContentUnavailableView.search(text: search)
                } else {
                    ManagementSection(title: "Shared chats") {
                        if chats.isEmpty {
                            ManagementHint(title: "Chats from your computer will appear here when you share them.",
                                           icon: "bubble.left.and.bubble.right")
                        }
                        ForEach(chats) { chat in
                            if chat.id != chats.first?.id { Divider().padding(.leading, 55) }
                            NavigationLink {
                                ChatManagementView(client: client, chatID: chat.id, onExpired: onExpired)
                            } label: {
                                ManagementRow(title: Text(verbatim: chat.title),
                                              detail: Text(verbatim: managementStatusText(chat.status)),
                                              icon: "bubble.left", destination: true)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                if state.isWorkspace && search.isEmpty {
                    ManagementSection(title: "Projects for new chats") {
                        if state.projects.isEmpty {
                            ManagementHint(title: "Projects you share from your computer will appear here.", icon: "folder")
                        }
                        ForEach(state.projects) { project in
                            if project.id != state.projects.first?.id { Divider().padding(.leading, 55) }
                            ManagementRow(title: Text(verbatim: project.name), icon: "folder")
                        }
                    }
                }
            }
        }
        .navigationTitle("Workspace")
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Find a shared chat")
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
            ManagementPage {
                if state.canCreateChat {
                    ManagementSection(title: "First message") {
                        TextField("What would you like to work on?", text: $draft, axis: .vertical)
                            .lineLimit(4...10)
                            .accessibilityLabel("First message")
                            .managementField()
                            .padding(14)
                        if draft.utf16.count > 20_000 {
                            ManagementHint(title: "Shorten the message to 20,000 characters.", icon: "exclamationmark.circle")
                        }
                    }

                    ManagementSection(title: "Chat settings") {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Project").font(.subheadline.weight(.medium)).accessibilityHidden(true)
                            Picker("Project", selection: $projectID) {
                                Text("No project").tag(nil as String?)
                                ForEach(state.projects) { Text(verbatim: $0.name).tag(Optional($0.id)) }
                                if let projectID, !state.hasProject(projectID) {
                                    Text("Unavailable").tag(Optional(projectID))
                                }
                            }
                            .labelsHidden()
                            .pickerStyle(.menu)
                            .frame(minHeight: 44, alignment: .leading)
                        }
                        .padding(.horizontal, 14)
                        .padding(.top, 12)
                        .padding(.bottom, 4)
                        if !state.hasProject(projectID) {
                            ManagementHint(title: "This project is no longer available. Choose another project.",
                                           icon: "exclamationmark.circle")
                        }
                        Divider().padding(.leading, 14)
                        NavigationLink {
                            ModelEditor(client: client, chatID: nil, draft: $selection, onExpired: onExpired)
                        } label: {
                            ManagementRow(title: Text("Model"), detail: modelName, icon: "cpu", destination: true)
                        }
                        .buttonStyle(.plain)
                        if selection != nil {
                            Button("Use Desktop Default") { selection = nil }
                                .frame(minHeight: 44)
                                .padding(.horizontal, 14)
                        }
                    }

                    VStack(alignment: .leading, spacing: 10) {
                        Button {
                            let (text, project, model) = (draft, projectID, selection)
                            monitor.submit {
                                _ = try await client.create(text, projectID: project, selection: model, operationID: UUID())
                                return "Chat created. Open Chats to follow the run."
                            } accepted: {
                                draft = ""
                            }
                        } label: {
                            Label("Create Chat and Send", systemImage: "arrow.up")
                                .font(.body.weight(.semibold))
                                .padding(.vertical, 7)
                                .frame(maxWidth: .infinity, minHeight: 44)
                        }
                        .buttonStyle(.borderedProminent)
                        .disabled(!state.hasProject(projectID) || !ManagementInput.validMessage(draft))

                        Text("Sending opens this chat on your computer and starts a run that may use paid credits.")
                            .font(.footnote)
                            .foregroundStyle(ConvokeStyle.muted)
                    }
                } else {
                    ContentUnavailableView("Chat creation unavailable", systemImage: "lock",
                                           description: Text("Check workspace sharing and desktop controls."))
                }
            }
        }
        .navigationTitle("New Chat")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var modelName: Text {
        if let selection {
            Text(verbatim: [selection.provider, selection.model, selection.reasoningMode]
                .compactMap { $0 }.joined(separator: " · "))
        } else {
            Text("Desktop default")
        }
    }
}
