import ConvokeDomain
import SwiftUI

struct DraftShelf: View {
    let drafts: NewChatDraft
    let workspace: WorkspaceState
    @Environment(\.dismiss) private var dismiss
    @State private var renameID: UUID?
    @State private var proposedName = ""
    @State private var discardID: UUID?

    var body: some View {
        NavigationStack {
            List {
                if !drafts.active.isEmpty {
                    Section {
                        row(drafts.active, current: true)
                        Button("Save and start a new draft", systemImage: "square.and.pencil") {
                            if drafts.start() { dismiss() }
                        }
                        .disabled(!drafts.canSwitch || drafts.isFull)
                    } header: {
                        Text("Editing")
                    } footer: {
                        if !drafts.canSwitch {
                            Text("Shorten the message or remove an oversized attachment before switching drafts.")
                        } else if drafts.isFull {
                            Text("All seven slots are full. Switch to a saved draft or delete one to free space.")
                        }
                    }
                }
                Section {
                    ForEach(drafts.saved) { entry in
                        row(entry, current: false)
                    }
                } header: {
                    if !drafts.saved.isEmpty { Text("Saved") }
                } footer: {
                    Text("Switching saves your edits. Drafts and attachments stay on this device until you disconnect or quit the app.")
                }
            }
            .navigationTitle("Drafts")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .alert("Rename draft", isPresented: Binding(
                get: { renameID != nil }, set: { if !$0 { renameID = nil } }
            ), presenting: renameID) { id in
                TextField("Name", text: $proposedName)
                Button("Cancel", role: .cancel) {}
                Button("Save") { drafts.rename(id, to: proposedName) }
                    .disabled(ManagementInput.title(proposedName) == nil)
            }
            .confirmationDialog("Delete this draft and its contents?", isPresented: Binding(
                get: { discardID != nil }, set: { if !$0 { discardID = nil } }
            ), titleVisibility: .visible, presenting: discardID) { id in
                Button("Delete Draft", role: .destructive) {
                    drafts.discard(id)
                    if !drafts.hasDrafts { dismiss() }
                }
                Button("Cancel", role: .cancel) {}
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func row(_ entry: NewChatDraft.Entry, current: Bool) -> some View {
        HStack {
            Button {
                if current || drafts.resume(entry.id) { dismiss() }
            } label: {
                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: entry.title).font(.body.weight(.medium)).lineLimit(2)
                    if let details = details(for: entry) {
                        Text(verbatim: details).font(.footnote).foregroundStyle(.secondary).lineLimit(2)
                    }
                }
                .privacySensitive()
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(current ? "Continue editing" : "Save current edits and resume this draft")
            .disabled(!current && !drafts.canSwitch)
            Menu {
                Button("Rename", systemImage: "pencil") {
                    proposedName = entry.title
                    renameID = entry.id
                }
                Button("Delete", systemImage: "trash", role: .destructive) { discardID = entry.id }
            } label: {
                Image(systemName: "ellipsis.circle").frame(width: 44, height: 44)
            }
            .accessibilityLabel("Options for \(entry.title)")
        }
    }

    private func details(for entry: NewChatDraft.Entry) -> String? {
        var parts: [String] = []
        if let id = entry.projectID {
            parts.append(workspace.projects.first { $0.id == id }?.name ?? "Unavailable project")
        }
        if let label = entry.selectedLabel { parts.append(label) }
        if let file = entry.attachment, file.name != entry.title { parts.append(file.name) }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}
