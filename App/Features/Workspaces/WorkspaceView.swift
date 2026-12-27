import ConvokeDomain
import SwiftUI

struct WorkspaceView: View {
    let client: any DesktopManagement
    let onExpired: @MainActor () -> Void
    let openChat: (ChatSummary) -> Void
    let startChat: (DesktopProject?) -> Void
    @State private var query = ""
    @State private var activeOnly = false
    @State private var managementID: String?

    var body: some View {
        ManagementForm(client: client, onExpired: onExpired, load: { try await client.workspace() }) { state, _ in
            directory(state)
                .toolbar {
                    if state.canCreateChat {
                        ToolbarItem(placement: .topBarTrailing) {
                            Button("New chat", systemImage: "square.and.pencil") { startChat(nil) }
                        }
                    }
                }
        }
        .navigationTitle("Workspace")
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always),
                    prompt: "Chats and projects")
        .navigationDestination(item: $managementID) { id in
            ChatManagementView(client: client, chatID: id, onExpired: onExpired)
        }
    }

    private func directory(_ state: WorkspaceState) -> some View {
        let terms = query.split(whereSeparator: { $0.isWhitespace }).map(String.init)
        let chats = state.chats.filter { chat in
            (!activeOnly || ["running", "waiting_for_input"].contains(chat.sidebarStatus ?? chat.status))
                && terms.allSatisfy { term in
                    chat.title.localizedStandardContains(term) ||
                    chat.project?.name.localizedStandardContains(term) == true
                }
        }
        let projects = state.projects.filter { project in
            !activeOnly && terms.allSatisfy { project.name.localizedStandardContains($0) }
        }

        return List {
            Picker("Chats", selection: $activeOnly) {
                Text("All").tag(false)
                Text("Active").tag(true)
            }
            .pickerStyle(.segmented)
            .listRowInsets(EdgeInsets())
            .listRowBackground(Color.clear)

            if !projects.isEmpty {
                Section("Projects") {
                    ForEach(projects) { project in
                        if state.canCreateChat {
                            Button { startChat(project) } label: {
                                HStack {
                                    Label(project.name, systemImage: "folder")
                                    Spacer()
                                    Label("New chat", systemImage: "square.and.pencil")
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(ConvokeStyle.accent)
                                        .layoutPriority(1)
                                }
                                .frame(minHeight: 44)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityHint("Start a chat in this project")
                        } else {
                            Label(project.name, systemImage: "folder")
                        }
                    }
                }
            }
            if !chats.isEmpty {
                Section("Chats") {
                    ForEach(chats) { chat in
                        row(chat)
                    }
                }
            } else if !terms.isEmpty && projects.isEmpty {
                ContentUnavailableView.search(text: query).listRowBackground(Color.clear)
            } else if activeOnly {
                ContentUnavailableView("No active chats", systemImage: "checkmark.circle",
                    description: Text("Chats running or waiting for you will appear here."))
                    .listRowBackground(Color.clear)
            } else if terms.isEmpty {
                ContentUnavailableView("No shared chats", systemImage: "bubble.left.and.bubble.right",
                    description: Text("Share chats from Convoke on your computer to see them here."))
                    .listRowBackground(Color.clear)
            }
        }
        .scrollDismissesKeyboard(.interactively)
    }

    private func row(_ chat: ChatSummary) -> some View {
        HStack(spacing: 6) {
            Button { openChat(chat) } label: {
                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: chat.title).lineLimit(2)
                    if let project = chat.project {
                        Text(verbatim: project.name)
                            .font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                    }
                    let displayStatus = chat.sidebarStatus ?? chat.status
                    if displayStatus != "idle" && displayStatus != "completed" {
                        Text(verbatim: managementStatusText(displayStatus))
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            Button {
                managementID = chat.id
            } label: {
                Image(systemName: "info.circle")
                    .foregroundStyle(.secondary)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("Manage \(chat.title)")
        }
        .buttonStyle(.plain)
    }
}
