import ConvokeDomain
import ConvokeRemote
import SwiftUI

/// Only the current chat's shared material is in scope. Activity names do not
/// identify unique paths and must never be used to look up an attachment.
struct ChatReviewView: View {
    let session: ChatSession
    let chatID: String
    @Environment(\.dismiss) private var dismiss
    @State private var changes = true
    @State private var search = ""
    @State private var index = ReviewIndex()

    private var detail: ChatDetail? {
        guard let detail = session.transcript?.detail, detail.summary.id == chatID else { return nil }
        return detail
    }

    private var service: DesktopBridge? {
        guard let bridge = session.management as? DesktopBridge, bridge.allowsFileDownloads,
              !session.failed else { return nil }
        return bridge
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("Review", selection: $changes) {
                    Text("Changes").tag(true)
                    Text("Files").tag(false)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal)
                .padding(.bottom, 8)
                if detail != nil {
                    results
                } else {
                    ContentUnavailableView("Chat unavailable", systemImage: "lock")
                }
            }
            .navigationTitle("Files & changes")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .searchable(text: $search, prompt: "Find a file")
            .task(id: detail) {
                guard let detail else { index = ReviewIndex(); return }
                let next = await ReviewIndex.build(detail)
                guard !Task.isCancelled, detail == self.detail else { return }
                index = next
            }
        }
        .privacySensitive()
    }

    private func matches(_ name: String) -> Bool {
        search.isEmpty || name.localizedCaseInsensitiveContains(search)
    }

    private var results: some View {
        let patches = index.patches.filter { matches($0.patch.name) }
        let reports = index.reports.filter { (!changes || $0.file.isChange) && matches($0.file.name) }
        let files = index.files.filter { (!changes || $0.isPatch) && matches($0.name) }
        return List {
            if changes && !patches.isEmpty {
                Section("Diffs shared in messages") {
                    ForEach(patches) { entry in
                        PatchDisclosure(patch: entry.patch, source: entry.source)
                    }
                }
            }
            if !files.isEmpty {
                Section(changes ? "Shared patches" : "Shared files") {
                    ForEach(files) { file in
                        if let request = file.request, let service, request.item.exportFilename != nil,
                           request.matches(detail) {
                            NavigationLink {
                                SharedFilePreview(session: session, service: service, request: request)
                            } label: {
                                Label(file.name, systemImage: request.item.isPreviewImage ? "photo" : file.isPatch ? "doc.badge.gearshape" : "doc")
                            }
                            .disabled(session.busy)
                        } else {
                            Label(file.name, systemImage: "doc").foregroundStyle(.secondary)
                        }
                    }
                }
            }
            if !reports.isEmpty {
                Section {
                    ForEach(reports) { report in
                        HStack {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(verbatim: report.file.name).font(.subheadline.weight(.medium))
                                Text(verbatim: report.subtitle).font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                            ReviewCounts(added: report.file.added, removed: report.file.removed)
                        }
                        .textSelection(.enabled)
                    }
                } header: {
                    Text(changes ? "Reported changes" : "File activity")
                } footer: {
                    Text("Each row is a file event from this chat. The computer shares names and counts, so separate files can have the same name.")
                }
            }
        }
        .listStyle(.insetGrouped)
        .overlay {
            if files.isEmpty && reports.isEmpty && (!changes || patches.isEmpty) {
                if !search.isEmpty {
                    ContentUnavailableView.search(text: search)
                } else if changes {
                    ContentUnavailableView("No changes shared", systemImage: "plus.forwardslash.minus",
                        description: Text("File edits and unified diffs shared in this chat appear here."))
                } else {
                    ContentUnavailableView("No files shared", systemImage: "folder",
                        description: Text("This view includes attachments and file activity from this chat."))
                }
            }
        }
    }
}

private struct ReviewIndex: Sendable {
    struct Patch: Identifiable, Sendable {
        let id: String
        let source: String
        let patch: SharedPatch
    }
    struct Report: Identifiable, Sendable {
        let id: Int
        let file: ReportedFile
        let subtitle: String
    }
    struct File: Identifiable, Sendable {
        let id: String
        let name: String
        let request: ArtifactRequest?
        var isPatch: Bool { ["patch", "diff"].contains((name as NSString).pathExtension.lowercased()) }
    }

    var patches: [Patch] = []
    var reports: [Report] = []
    var files: [File] = []

    nonisolated static func build(_ detail: ChatDetail) async -> Self {
        var index = Self()
        func record(_ blocks: [ReplyBlock]) {
            for case .activity(let actions) in blocks.reversed() {
                for action in actions.reversed() {
                    for file in action.files {
                        let subtitle = file.isChange || file.action == "read" || file.action == "referenced"
                            ? file.action.capitalized : action.title
                        index.reports.append(Report(id: index.reports.count, file: file, subtitle: subtitle))
                    }
                }
            }
        }
        record(detail.pendingBlocks)
        for message in detail.messages.reversed() where message.chatID == detail.summary.id {
            if Task.isCancelled { break }
            record(message.blocks)
            for (offset, patch) in SharedPatch.inMessage(message.text).enumerated() {
                index.patches.append(Patch(id: "\(message.id):\(offset)", source: message.role == .user ? "You" : "Assistant", patch: patch))
            }
            for item in message.artifacts where item.displayFilename != nil {
                let request = ArtifactRequest(chatID: message.chatID, messageID: message.id, item: item)
                index.files.append(File(id: "\(message.id):artifact:\(item.id)", name: item.name, request: request))
            }
            for (offset, name) in message.fileNames.enumerated() where !message.artifacts.contains(where: { $0.name == name }) {
                index.files.append(File(id: "\(message.id):name:\(offset)", name: name, request: nil))
            }
        }
        return index
    }
}
