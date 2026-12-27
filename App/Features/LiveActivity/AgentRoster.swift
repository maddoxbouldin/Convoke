import ConvokeDomain
import Foundation

/// One row per shared conversation, including work in its agent lanes.
struct AgentRoster {
    private typealias Status = AgentActivityAttributes.Status
    private struct Entry {
        let chat: ChatSummary
        let status: Status
        let observed: Date
    }

    private var entries: [Entry] = []

    mutating func replace(_ chats: [ChatSummary], now: Date) {
        let previous = Dictionary(uniqueKeysWithValues: entries.map { ($0.chat.id, $0) })
        var seen = Set<String>()
        entries = chats.compactMap { chat in
            guard seen.insert(chat.id).inserted else { return nil }
            return Self.entry(chat, previous: previous[chat.id], now: now)
        }
    }

    mutating func update(_ detail: ChatDetail, needsApproval: Bool, now: Date) {
        let chat = detail.summary
        let index = entries.firstIndex { $0.chat.id == chat.id }
        let previous = index.map { entries.remove(at: $0) }
        let entry: Entry?
        if needsApproval || detail.question?.answerPending == false {
            entry = Entry(chat: chat, status: needsApproval ? .approval : .input, observed: now)
        } else {
            entry = Self.entry(chat, previous: previous, now: now)
        }
        if let entry { entries.insert(entry, at: index ?? 0) }
    }

    private static func entry(_ chat: ChatSummary, previous: Entry?, now: Date) -> Entry? {
        // The desktop folds worker activity and approval waits into sidebarStatus.
        switch chat.sidebarStatus ?? chat.status {
        case "waiting_for_input":
            return Entry(chat: chat, status: .input, observed: now)
        case "running":
            return Entry(chat: chat, status: .working, observed: now)
        case "completed":
            // Don't let old history start an activity or displace a recent result.
            guard let previous else { return nil }
            if previous.status == .done { return previous }
            return Entry(chat: chat, status: .done, observed: now)
        default:
            return nil
        }
    }

    func snapshot(showTitles: Bool, now: Date) -> AgentActivityAttributes.ContentState {
        let recent = entries.filter { now.timeIntervalSince($0.observed) < 60 }
        let attention = recent.filter { $0.status == .approval || $0.status == .input }
        let running = recent.filter { $0.status == .working }
        let done = recent.filter { $0.status == .done }
        let rows = (attention + running + done).prefix(4).map { entry in
            AgentActivityAttributes.Row(
                title: showTitles ? Self.label(entry.chat.title, bytes: 96) : nil,
                project: showTitles ? Self.label(entry.chat.project?.name, bytes: 48) : nil,
                status: entry.status
            )
        }
        return .init(active: attention.count + running.count, attention: attention.count, rows: rows)
    }

    // Bound encoded data, including multi-byte characters and JSON escaping.
    private static func label(_ value: String?, bytes: Int) -> String? {
        guard let value, !value.contains("://") else { return nil }
        let line = value.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
        var result = ""
        for character in line {
            guard result.utf8.count + character.utf8.count <= bytes else { break }
            guard !character.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) else { continue }
            result.append(character)
        }
        return result.isEmpty ? nil : result
    }
}
