import Foundation

public struct DesktopProject: Identifiable, Equatable, Sendable {
    public let id, name: String

    public init?(id: String, name: String) {
        let label = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !label.isEmpty else { return nil }
        self.id = id
        self.name = label
    }
}

public struct ChatSection: Identifiable, Equatable, Sendable {
    public let project: DesktopProject?
    public var id: String? { project?.id }
    public private(set) var chats: [ChatSummary]

    /// Input is newest first. Keep first appearance order, with unknown membership last.
    public static func grouped(_ chats: [ChatSummary]) -> [Self] {
        var sections: [Self] = []
        var positions: [String: Int] = [:]
        var unknown: [ChatSummary] = []
        for chat in chats {
            guard let project = chat.project else {
                unknown.append(chat)
                continue
            }
            if let index = positions[project.id] {
                sections[index].chats.append(chat)
            } else {
                positions[project.id] = sections.count
                sections.append(Self(project: project, chats: [chat]))
            }
        }
        if !unknown.isEmpty { sections.append(Self(project: nil, chats: unknown)) }
        return sections
    }
}
