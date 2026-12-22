import Foundation

/// Presentation data from a phone turn. Never used to authorize an action.
public struct ReplyTurn: Decodable, Equatable, Sendable {
    public struct Model: Decodable, Equatable, Sendable {
        public let provider, model, reasoning: String
    }
    public struct Totals: Decodable, Equatable, Sendable {
        public let main, workers: Double?
        public let mainApproximate, workersApproximate: Bool?
    }
    public struct Event: Decodable, Equatable, Sendable {
        public let type: String
        public let text, status, title, path, commandId: String?
        public let files: [Change]?
    }
    public struct Change: Decodable, Equatable, Sendable {
        public let action, path: String
        public let added, removed: Int?
    }
    public let id: String
    public let modelDisplay: Model?
    public let createdAt, finishedAt: String?
    public let tokenTotals: Totals?
    public let events: [Event]

    public var changes: [Change] {
        var seen = Set<String>()
        var result = [Change]()
        for event in events.reversed() {
            guard let files = event.files, !files.isEmpty else { continue }
            if let id = event.commandId, !seen.insert(id).inserted { continue }
            result += files.filter { $0.action != "read" }.reversed()
        }
        return result.reversed()
    }
}
