import Foundation
import ConvokeDomain
import ConvokeNetworking

func roleBlocks(_ role: ChatMessage.Role, _ id: String?, in turns: [String: Turn]?,
                agent: String, text: String) -> [ReplyBlock] {
    guard role == .assistant, let id, let turn = turns?[id], turn.id == id else { return [] }
    return turn.replyBlocks(agent: agent, text: text)
}

private struct Section: Hashable {
    let call, id: String?
}

private enum Entry {
    case prose(Section, String, commentary: Bool)
    case action(Activity)
}

extension Turn {
    // The desktop bounds the event window independently of the canonical reply.
    // Keep final text authoritative even when only a suffix of the stream survived.
    func replyBlocks(agent: String, text: String?, update: String? = nil) -> [ReplyBlock] {
        guard agentId == agent, !events.isEmpty else { return [] }
        let live = ["running", "planning", "queued"].contains(status)
        var entries: [Entry] = []
        var activityIndices: [String: Int] = [:]
        var sections: [Section: Int] = [:]
        var call: String?
        for event in events where event.phase != "planning" && event.phase != "review" {
            if event.type == "provider_call_started" { call = event.callId }
            let key = Section(call: event.callId ?? call, id: event.sectionId)
            switch event.type {
            case "assistant_commentary", "assistant_commentary_delta", "text_delta":
                guard let fragment = event.text, !fragment.isEmpty else { continue }
                let commentary = event.type != "text_delta"
                if event.type == "assistant_commentary", key.id != nil, let index = sections[key] {
                    entries[index] = .prose(key, fragment, commentary: true)
                    continue
                }
                if event.type != "assistant_commentary", case let .prose(last, prior, wasCommentary) = entries.last,
                   last == key, wasCommentary == commentary, !commentary || key.id != nil {
                    entries[entries.count - 1] = .prose(key, prior + fragment, commentary: commentary)
                } else {
                    if commentary { sections[key] = entries.count }
                    entries.append(.prose(key, fragment, commentary: commentary))
                }
            case "command_activity", "web_search_activity", "workspace_file", "browser_opened",
                 "mcp_tool_activity", "computer_activity", "convoke_chat_message", "action_approval", "checklist":
                if let token = event.commandId ?? event.activityId {
                    let identity = [key.call ?? "", event.type, token].joined(separator: ":")
                    if let index = activityIndices[identity] {
                        entries[index] = .action(event)
                        continue
                    }
                    activityIndices[identity] = entries.count
                }
                entries.append(.action(event))
            default: continue
            }
        }
        guard !entries.isEmpty else { return [] }

        let answer = (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let latest = (update ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        var remaining = answer[...]
        var blocks: [ReplyBlock] = []
        var actions: [ReplyBlock.Action] = []
        var hasCommentary = false
        func appendText(_ source: String) {
            let value = source.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !value.isEmpty else { return }
            if !actions.isEmpty {
                blocks.append(.activity(actions))
                actions = []
            }
            blocks.append(.text(value))
        }
        for entry in entries {
            switch entry {
            case .action(let event):
                if let action = event.displayAction(live: live) { actions.append(action) }
            case .prose(_, let source, let commentary):
                let part = source.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !part.isEmpty else { continue }
                if commentary { hasCommentary = true }
                if !remaining.isEmpty, remaining.drop(while: { $0.isWhitespace }).hasPrefix(part),
                   let match = remaining.range(of: part) {
                    appendText(part)
                    remaining = remaining[match.upperBound...]
                } else if commentary && !answer.contains(part) {
                    appendText(part)
                } else if answer.isEmpty || (!answer.contains(part) && !part.hasPrefix(answer) && !answer.hasPrefix(part)) {
                    // Intermediate public output may be absent from the saved final message.
                    appendText(part)
                }
            }
        }
        if !hasCommentary && !latest.isEmpty && !answer.contains(latest) { appendText(latest) }
        appendText(String(remaining))
        if !actions.isEmpty { blocks.append(.activity(actions)) }
        return blocks
    }
}

private extension Activity {
    func displayAction(live: Bool) -> ReplyBlock.Action? {
        let failed = ["failed", "denied"].contains(status ?? "") || (exitCode ?? 0) != 0
        let stopped = ["cancelled", "canceled", "interrupted"].contains(status ?? "")
        let running = live && ["started", "running", "pending", "reviewing", "steering"].contains(status ?? "")
        var command: CommandReport?
        var reports: [ReportedFile] = []
        var details: [String] = []
        let label: String
        let symbol: String
        switch type {
        case "command_activity":
            label = running ? "Running command" : failed ? "Command failed" : stopped ? "Command stopped" : "Ran command"
            symbol = "terminal"
            let completed = !failed && (status == "succeeded" || status == "completed")
            let state: CommandReport.State
            if status == "denied" { state = .denied }
            else if failed { state = .failed }
            else if stopped { state = .stopped }
            else if status == "skipped" { state = .skipped }
            else if running { state = status == "pending" ? .pending : .running }
            else if completed || exitCode == 0 { state = .succeeded }
            else { state = .reported }

            command = CommandReport(state, reportedAt: Self.timestamp(updatedAt) ?? Self.timestamp(at))
            reports = (files ?? []).map {
                ReportedFile(name: $0.path, action: $0.action, added: $0.added, removed: $0.removed,
                             completed: completed)
            }
            details = (files ?? []).map { file in
                let counts = [file.added.map { "+\($0)" }, file.removed.map { "−\($0)" }].compactMap { $0 }
                return ([file.action.capitalized, file.path] + counts).joined(separator: " ")
            }
            if let exitCode { details.append("Exit code \(exitCode)") }
        case "workspace_file":
            if let path { reports = [ReportedFile(name: path, action: "referenced")] }
            label = "File · " + (path ?? "Workspace"); symbol = "doc"
        case "web_search_activity": label = running ? "Searching the web" : "Searched the web"; symbol = "globe"
        case "browser_opened": label = "Opened browser"; symbol = "safari"
        case "mcp_tool_activity":
            label = listing == true ? "Listed tools" : running ? "Using tool" : "Used tool"
            symbol = "wrench.and.screwdriver"
        case "computer_activity": label = title ?? "Used computer"; symbol = "desktopcomputer"
        case "convoke_chat_message": label = "Agent message"; symbol = "bubble.left.and.bubble.right"
        case "action_approval": label = "Approval request"; symbol = "shield"
        case "checklist":
            guard let items, !items.isEmpty else { return nil }
            let done = items.filter { $0.status == "completed" }.count
            label = "Checklist · \(done) of \(items.count) complete"
            symbol = "checklist"
            details = items.map { item in
                let marker = item.status == "completed" ? "✓" : item.status == "in_progress" && live ? "…" : "○"
                return marker + "  " + item.text
            }
        default: return nil
        }
        if type != "command_activity", let status, !running {
            details.append(status.replacingOccurrences(of: "_", with: " ").capitalized)
        }
        return .init(label, symbol: symbol, details: details, running: running, failed: failed,
                     files: reports, command: command)
    }

    static func timestamp(_ value: String?) -> Date? {
        guard let value else { return nil }
        return (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(value))
            ?? (try? Date.ISO8601FormatStyle().parse(value))
    }
}
