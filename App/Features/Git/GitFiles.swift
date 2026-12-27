import ConvokeDomain
import SwiftUI

struct GitFolderView: View {
    let model: PhoneRepository
    let folder: String
    @State private var rows: [GitReply.Row] = []
    @State private var more = false

    var body: some View {
        List {
            GitLoadState(model: model)
            if rows.isEmpty && !model.busy && model.failure == nil {
                ContentUnavailableView("No files", systemImage: "folder")
            }
            ForEach(rows) { item in
                NavigationLink {
                    if item.directory == true {
                        GitFolderView(model: model, folder: item.path)
                            .navigationTitle(item.name)
                    } else {
                        GitTextView(model: model, file: item.path, staged: nil, version: nil)
                    }
                } label: {
                    Label(item.name, systemImage: item.directory == true ? "folder" : "doc.text")
                }
            }
            if more {
                Button("Load more") { Task { await load(append: true) } }
            }
        }
        .disabled(model.busy)
        .task(id: folder) { await load() }
        .refreshable { await load() }
    }

    private func load(append: Bool = false) async {
        let offset = append ? rows.count : 0
        if !append { rows.removeAll(); more = false }
        guard let result = await model.call("tree", GitInput(path: folder, offset: offset)) else { return }
        let known = Set(rows.map(\.path))
        rows += (result.rows ?? []).filter { !known.contains($0.path) }
        more = result.more == true
    }
}

struct GitTextView: View {
    let model: PhoneRepository
    let file: String
    let staged: Bool?
    let version: String?
    @State private var result: GitReply?
    @State private var pending: GitChange?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        List {
            GitLoadState(model: model)
            if let result {
                Text(verbatim: file).font(.footnote.monospaced()).foregroundStyle(.secondary)
                if let text = result.text, !text.isEmpty {
                    if staged != nil {
                        WorktreePatch(text: text)
                    } else {
                        ScrollView(.horizontal) {
                            Text(verbatim: text).font(.caption.monospaced()).textSelection(.enabled)
                                .fixedSize(horizontal: true, vertical: true)
                        }
                    }
                } else {
                    Text(staged == nil ? "Empty file" : "No patch available")
                }
                if result.truncated == true {
                    Text("Showing part of this file. Review it on the computer before staging.").font(.footnote)
                }
                if let staged, let proof = result.proof {
                    Button(staged ? "Unstage file" : "Stage file") {
                        pending = GitChange(title: staged ? "Unstage" : "Stage", details: file,
                                            action: staged ? "unstage" : "stage",
                                            input: GitInput(path: file, version: version, proof: proof))
                    }
                }
            }
        }
        .navigationTitle(staged == nil ? "File" : staged == true ? "Staged changes" : "Changes")
        .disabled(model.busy)
        .task { await load() }
        .refreshable { await load() }
        .confirmGitChange($pending) { change in
            Task { if await model.apply(change) { dismiss() } }
        }
    }

    private func load() async {
        result = await model.call(staged == nil ? "read" : "patch", GitInput(path: file, staged: staged))
    }
}

/// Use the same context-aware patch parser as Files & changes, with hunks open.
struct WorktreePatch: View {
    let text: String
    @State private var patch: SharedPatch?
    @State private var ready = false

    var body: some View {
        Group {
            if let patch {
                ReviewCounts(added: patch.added, removed: patch.removed)
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(patch.lines.indices, id: \.self) { index in
                        let line = patch.lines[index]
                        let tint = color(line.kind)
                        Text(verbatim: line.text)
                            .font(.caption.monospaced())
                            .foregroundStyle(tint)
                            .padding(4)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(tint.opacity(line.kind == .context ? 0 : 0.11))
                    }
                }
                .textSelection(.enabled)
            } else if ready {
                Text(verbatim: text).font(.caption.monospaced()).textSelection(.enabled)
            } else {
                ProgressView()
            }
        }
        .task(id: text) {
            let value = text
            let parsed = await Task.detached(priority: .userInitiated) { SharedPatch.parse(value) }.value
            guard !Task.isCancelled else { return }
            patch = parsed.count == 1 ? parsed.first : nil
            ready = true
        }
    }

    private func color(_ kind: SharedPatch.Kind) -> Color {
        switch kind {
        case .context: .primary
        case .addition: ConvokeStyle.online
        case .deletion: .red
        case .header: .secondary
        }
    }
}

struct GitIncomingReview: View {
    let model: PhoneRepository
    let state: GitReply
    let head, remote, branch: String
    @State private var pending: GitChange?
    @State private var result: GitReply?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        List {
            GitLoadState(model: model)
            Section("Fetched revision") {
                Text("\(head.prefix(7)) → \(remote.prefix(7))").font(.caption.monospaced())
                Text("Only a fast-forward is allowed. Fetch again to check for a newer revision.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            if let result {
                if let text = result.text, !text.isEmpty { WorktreePatch(text: text) }
                if let proof = result.proof, state.files?.isEmpty == true {
                    Button("Fast-forward to fetched commit") {
                        pending = GitChange(title: "Fast-forward", details: "Advance \(branch) on the computer to \(remote.prefix(7))?",
                                            action: "update", input: GitInput(version: state.version, proof: proof))
                    }
                } else {
                    Text("Commit local changes before updating this branch.").font(.footnote)
                }
            }
        }
        .disabled(model.busy)
        .navigationTitle("Incoming changes")
        .task { result = await model.call("incoming", GitInput(version: state.version)) }
        .confirmGitChange($pending) { change in
            Task { if await model.apply(change) { dismiss() } }
        }
    }
}
