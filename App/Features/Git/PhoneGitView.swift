import ConvokeRemote
import SwiftUI

/// Presented inside the chat's workbench navigation stack.
struct PhoneGitView: View {
    private enum Tab: String, CaseIterable { case changes = "Changes", files = "Files", branches = "Branches", pulls = "Pulls" }
    @State private var model: PhoneRepository
    @State private var tab = Tab.changes
    @State private var pending: GitChange?
    @State private var message = ""
    @State private var newBranch = ""
    @State private var pulls: [GitReply.Pull]?

    init(bridge: DesktopBridge, chatID: String) {
        _model = State(initialValue: PhoneRepository(bridge: bridge, chatID: chatID))
    }

    var body: some View {
        VStack(spacing: 0) {
            Picker("Repository view", selection: $tab) {
                ForEach(Tab.allCases, id: \.self) { tab in Text(tab.rawValue).tag(tab) }
            }
            .pickerStyle(.segmented)
            .padding(.horizontal)
            .disabled(model.busy)
            if tab == .files {
                GitFolderView(model: model, folder: "")
            } else {
                List {
                    GitLoadState(model: model)
                    if let notice = model.notice {
                        Button { model.notice = nil } label: {
                            Label(notice, systemImage: "checkmark.circle")
                                .foregroundStyle(ConvokeStyle.online)
                        }
                        .accessibilityHint("Dismiss")
                    }
                    if let state = model.state {
                        summary(state)
                        switch tab {
                        case .changes: changes(state)
                        case .branches: branches(state)
                        case .pulls: pullList(state)
                        case .files: EmptyView()
                        }
                    } else if !model.busy {
                        Button("Try again") { Task { await refresh() } }
                    }
                }
                .disabled(model.busy)
                .refreshable { await refresh() }
            }
        }
        .navigationTitle("Repository")
        .navigationBarTitleDisplayMode(.inline)
        .privacySensitive()
        .interactiveDismissDisabled(model.busy)
        .task(id: tab) {
            guard tab != .files else { return }
            await refresh()
        }
        .confirmGitChange($pending) { change in
            Task {
                if await model.apply(change) {
                    if change.action == "commit" { message = "" }
                    if change.action == "create" { newBranch = "" }
                }
            }
        }
    }

    private func refresh() async {
        pulls = nil
        model.notice = nil
        await model.refresh()
        if tab == .pulls, let state = model.state, state.repository != nil, !Task.isCancelled {
            pulls = await model.call("pulls", state.pullInput())?.pulls
        }
    }

    @ViewBuilder private func summary(_ state: GitReply) -> some View {
        Section {
            HStack {
                Image(systemName: "arrow.triangle.branch")
                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: state.branch ?? "No branch").font(.headline)
                    if let repo = state.repository ?? state.upstream {
                        Text(verbatim: repo).font(.caption).foregroundStyle(.secondary)
                    }
                }
                Spacer()
                if let head = state.head {
                    Text(String(head.prefix(7))).font(.caption.monospaced()).foregroundStyle(.secondary)
                }
            }
            if let upstream = state.upstream {
                Text("\(state.ahead ?? 0) ahead · \(state.behind ?? 0) behind \(upstream)")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            if state.truncated == true {
                Text("Some changes are hidden or too large. Finish this review on the desktop.").font(.footnote)
            } else if state.writable != true {
                Text("Open the repository root on a local branch to make changes.").font(.footnote)
            }
        }
    }

    @ViewBuilder private func changes(_ state: GitReply) -> some View {
        let files = state.files ?? []
        let staged = files.filter(\.staged)
        let working = files.filter(\.modified)
        if files.isEmpty && state.truncated != true {
            Label("Working tree clean", systemImage: "checkmark.circle").foregroundStyle(ConvokeStyle.online)
        }
        if !working.isEmpty { changeList(working, state: state, staged: false) }
        if !staged.isEmpty {
            changeList(staged, state: state, staged: true)
            if state.writable == true {
                Section("Commit staged files") {
                    TextField("Commit message", text: $message, axis: .vertical).lineLimit(1...5)
                    Button("Commit staged changes") {
                        pending = GitChange(title: "Commit", details: "Commit \(staged.count) staged files to \(state.branch ?? "")?\n\n\(message)",
                                            action: "commit", input: GitInput(version: state.version, body: message))
                    }
                    .disabled(message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || message.utf16.count > 4000)
                }
            }
        }
        if state.writable == true, let branch = state.branch, let head = state.head, let repo = state.repository {
            Section("GitHub") {
                Button {
                    pending = GitChange(title: "Fetch", details: "Refresh origin/\(branch) from \(repo)? Your working files stay unchanged.",
                                        action: "fetch", input: GitInput(version: state.version, branch: branch))
                } label: { Label("Fetch branch", systemImage: "arrow.down.circle") }
                if let remote = state.remoteHead, remote != head {
                    NavigationLink {
                        GitIncomingReview(model: model, state: state, head: head, remote: remote, branch: branch)
                    } label: {
                        Label("Compare with origin/\(branch)", systemImage: "arrow.left.arrow.right")
                    }
                }
                Button {
                    pending = GitChange(title: "Push", details: "Publish \(branch) at \(head.prefix(7)) to \(repo) on GitHub?",
                                        action: "push", input: GitInput(version: state.version, branch: branch))
                } label: { Label("Push branch", systemImage: "arrow.up.circle") }
                if let base = state.defaultBranch, base != branch,
                   let url = URL(string: "https://github.com/\(repo)/compare/\(base)...\(branch)?quick_pull=1"),
                   url.host == "github.com" {
                    Link("Open comparison on GitHub", destination: url)
                }
            }
        }
    }

    private func changeList(_ files: [GitReply.Change], state: GitReply, staged: Bool) -> some View {
        Section(staged ? "Staged · \(files.count)" : "Working tree · \(files.count)") {
            ForEach(files) { file in
                NavigationLink {
                    GitTextView(model: model, file: file.path, staged: staged, version: state.version)
                } label: {
                    HStack {
                        Text(staged ? file.index : file.worktree).font(.caption.monospaced().bold())
                            .foregroundStyle(ConvokeStyle.muted).frame(width: 24)
                        VStack(alignment: .leading) {
                            Text(verbatim: file.path).font(.subheadline.monospaced())
                            if let old = file.originalPath { Text(verbatim: old).font(.caption).foregroundStyle(.secondary) }
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder private func branches(_ state: GitReply) -> some View {
        let canChange = state.writable == true && state.files?.isEmpty == true && state.head != nil
        if canChange {
            Section {
                TextField("New branch name", text: $newBranch)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                Button("Create and switch") {
                    pending = GitChange(title: "Create branch", details: "Create \(newBranch) from \(state.branch ?? "") and switch this workspace to it?",
                                        action: "create", input: GitInput(version: state.version, branch: newBranch))
                }.disabled(newBranch.isEmpty)
            }
        } else {
            Text("Switch branches and fast-forward after committing all changes.").font(.footnote)
        }
        Section("Local branches") {
            ForEach(state.branches ?? [], id: \.self) { branch in
                HStack {
                    Text(verbatim: branch)
                    Spacer()
                    if branch == state.branch {
                        Image(systemName: "checkmark").accessibilityLabel("Current branch")
                    } else if canChange {
                        Menu {
                            Button("Switch to branch") {
                                pending = GitChange(title: "Switch", details: "Switch the shared working tree to \(branch)?",
                                                    action: "switch", input: GitInput(version: state.version, branch: branch))
                            }
                            Button("Fast-forward current branch") {
                                pending = GitChange(title: "Fast-forward", details: "Advance \(state.branch ?? "") to \(branch) without a merge commit?",
                                                    action: "integrate", input: GitInput(version: state.version, branch: branch))
                            }
                        } label: { Image(systemName: "ellipsis.circle").frame(width: 44, height: 44) }
                        .accessibilityLabel("Branch actions")
                    }
                }
            }
        }
    }

    @ViewBuilder private func pullList(_ state: GitReply) -> some View {
        if state.repository == nil {
            Text("Open a repository with a GitHub origin to review pull requests.")
        } else if let pulls {
            Section("Open pull requests") {
                if pulls.isEmpty { Text("No open pull requests") }
                ForEach(pulls) { pull in
                    NavigationLink {
                        GitPullReview(model: model, state: state, pull: pull)
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(verbatim: pull.title)
                            Text("#\(pull.number) · \(pull.author) · \(pull.draft ? "Draft" : pull.base)")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
                if pulls.count == 30 { Text("Showing the latest 30 open pull requests.").font(.footnote) }
            }
        }
    }
}
