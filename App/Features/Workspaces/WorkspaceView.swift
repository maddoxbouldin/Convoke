import ConvokeDomain
import SwiftUI

struct WorkspaceView: View {
    let client: any DesktopManagement
    let onExpired: @MainActor () -> Void
    let newChat: () -> Void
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
                        Button(action: newChat) {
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
