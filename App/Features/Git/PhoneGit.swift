import ConvokeRemote
import Foundation
import Observation
import SwiftUI

struct GitInput: Encodable, Sendable {
    var path: String?
    var staged: Bool?
    var offset: Int?
    var version: String?
    var proof: String?
    var branch: String?
    var repository: String?
    var number: Int?
    var sha: String?
    var base: String?
    var body: String?
    var confirm: Bool?
}

/// The same chat-bound endpoint supplies worktree, file and pull request results.
/// No Git commands, credential, absolute directory or server URL cross this boundary.
struct GitReply: Decodable, Sendable {
    struct Change: Decodable, Identifiable, Sendable {
        let path, index, worktree: String
        let originalPath: String?
        var id: String { path }
        var staged: Bool { index != "." && index != "?" }
        var modified: Bool { worktree != "." }
    }
    struct Row: Decodable, Identifiable, Sendable {
        let path: String
        let directory, truncated: Bool?
        let added, removed: Int?
        let status, text: String?
        var id: String { path }
        var name: String { path.split(separator: "/").last.map(String.init) ?? path }
    }
    struct Pull: Decodable, Identifiable, Sendable {
        let number: Int
        let title, author, branch, base, sha: String
        let draft: Bool
        var id: Int { number }
    }
    let error, text, version, head, remoteHead, branch, upstream, repository, defaultBranch, proof, body: String?
    let writable, truncated, success, more: Bool?
    let ahead, behind, count: Int?
    let files: [Change]?
    let branches: [String]?
    let pulls: [Pull]?
    let rows: [Row]?

    func pullInput(_ pr: Pull? = nil) -> GitInput {
        GitInput(version: version, repository: repository, number: pr?.number, sha: pr?.sha, base: pr?.base)
    }
}

struct GitChange {
    let title, details, action: String
    let input: GitInput
}

@MainActor @Observable
final class PhoneRepository {
    let bridge: DesktopBridge
    let chatID: String
    var state: GitReply?
    var failure: String?
    var busy = false
    var notice: String?

    init(bridge: DesktopBridge, chatID: String) {
        self.bridge = bridge
        self.chatID = chatID
    }

    func call(_ action: String, _ input: GitInput = .init()) async -> GitReply? {
        guard !busy else { return nil }
        busy = true
        failure = nil
        defer { busy = false }
        do {
            let reply: GitReply = try await bridge.workbench("git", action: action, chatID: chatID, input: input)
            guard !Task.isCancelled else { return nil }
            if let error = reply.error { failure = error; return nil }
            return reply
        } catch {
            guard !Task.isCancelled else { return nil }
            failure = input.confirm == true
                ? "Couldn’t confirm the change. Refresh before trying again."
                : "Check your connection and desktop workbench permission."
            return nil
        }
    }

    func refresh() async {
        guard !busy else { return }
        let result = await call("status")
        if !Task.isCancelled { state = result }
    }

    @discardableResult
    func apply(_ change: GitChange) async -> Bool {
        var input = change.input
        input.confirm = true
        guard await call(change.action, input)?.success == true else { return false }
        notice = change.title + " completed"
        await refresh()
        return true
    }
}

extension View {
    func confirmGitChange(_ change: Binding<GitChange?>, perform: @escaping (GitChange) -> Void) -> some View {
        confirmationDialog("Confirm change", isPresented: Binding(
            get: { change.wrappedValue != nil },
            set: { if !$0 { change.wrappedValue = nil } }
        ), titleVisibility: .visible, presenting: change.wrappedValue) { intent in
            Button(intent.title) { perform(intent) }
            Button("Cancel", role: .cancel) {}
        } message: { intent in
            Text(verbatim: intent.details)
        }
    }
}

struct GitLoadState: View {
    let model: PhoneRepository
    var body: some View {
        if model.busy {
            ProgressView("Updating…")
        } else if let failure = model.failure {
            Label(failure, systemImage: "exclamationmark.triangle")
                .font(.subheadline)
                .foregroundStyle(ConvokeStyle.attention)
        }
    }
}
