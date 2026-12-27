import SwiftUI

struct GitPullReview: View {
    let model: PhoneRepository
    let state: GitReply
    let pull: GitReply.Pull
    @State private var rows: [GitReply.Row] = []
    @State private var more = false
    @State private var count: Int?
    @State private var details = ""
    @State private var comment = ""
    @State private var pending: GitChange?
    @State private var reviewed: Set<String> = []
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        List {
            GitLoadState(model: model)
            Section {
                Text(verbatim: pull.title).font(.headline)
                Text("\(pull.branch) → \(pull.base) · \(pull.sha.prefix(7))").font(.caption.monospaced())
                if !details.isEmpty { Text(verbatim: details).font(.subheadline).textSelection(.enabled) }
                if let repo = state.repository,
                   let url = URL(string: "https://github.com/\(repo)/pull/\(pull.number)"),
                   url.host == "github.com" {
                    Link("Open on GitHub", destination: url)
                }
            }
            if let count {
                Section("Files · \(reviewed.count) of \(count) reviewed") {
                    ForEach(rows) { file in
                        DisclosureGroup {
                            if let text = file.text, !text.isEmpty { WorktreePatch(text: text) }
                            if file.truncated == true {
                                Text("Review the complete file on GitHub.").font(.footnote)
                            }
                            Button(reviewed.contains(file.path) ? "Mark unread" : "Mark reviewed") {
                                if !reviewed.insert(file.path).inserted { reviewed.remove(file.path) }
                            }
                            .buttonStyle(.borderless)
                            .accessibilityHint("Local to this review")
                        } label: {
                            HStack {
                                if reviewed.contains(file.path) {
                                    Image(systemName: "checkmark.circle.fill").foregroundStyle(ConvokeStyle.online)
                                }
                                Text(verbatim: file.path).font(.subheadline.monospaced())
                                Spacer()
                                ReviewCounts(added: file.added, removed: file.removed)
                            }
                        }
                    }
                    if more {
                        Button("Load more files") { Task { await load(append: true) } }
                    } else if count > rows.count {
                        Text("See GitHub for remaining files.")
                    }
                }
                if state.writable == true && !pull.draft && model.failure == nil { review }
            }
        }
        .navigationTitle("Pull request #\(pull.number)")
        .disabled(model.busy)
        .interactiveDismissDisabled(model.busy)
        .task { await load() }
        .refreshable { await load() }
        .confirmGitChange($pending) { change in
            Task { if await model.apply(change) { dismiss() } }
        }
    }

    private var review: some View {
        Section("GitHub review") {
            TextField("Review comment", text: $comment, axis: .vertical).lineLimit(2...6)
            Button("Request changes") { prepare("requestChanges", "Request changes") }
                .disabled(comment.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || comment.utf16.count > 4000)
            Button("Approve") { prepare("approve", "Approve") }
                .disabled(comment.utf16.count > 4000)
            Button("Merge pull request") { prepare("mergePull", "Merge pull request") }
        }
    }

    private func prepare(_ action: String, _ title: String) {
        var input = state.pullInput(pull)
        let note = action == "mergePull" ? "" : comment
        input.body = note
        let target = "\(state.repository ?? "") #\(pull.number)\n\(pull.branch) → \(pull.base) · \(pull.sha.prefix(7))"
        pending = GitChange(title: title, details: target + (note.isEmpty ? "" : "\n\n" + note), action: action, input: input)
    }

    private func load(append: Bool = false) async {
        if !append {
            rows = []
            reviewed = []
            count = nil
            details = ""
            more = false
        }
        var input = state.pullInput(pull)
        input.offset = rows.count
        guard let result = await model.call("pullFiles", input) else { return }
        let known = Set(rows.map(\.path))
        rows += (result.rows ?? []).filter { !known.contains($0.path) }
        details = result.body ?? ""
        more = result.more == true
        count = result.count
    }
}
