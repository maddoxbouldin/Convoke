import Foundation

/// A navigation target scoped to one computer. No provider or permission is
/// inferred from a chat name, and these display hints never authorize actions.
public struct InboxItem: Identifiable, Equatable, Sendable {
    public struct ID: Hashable, Sendable, Codable {
        public let deviceID: UUID
        public let chatID: String
    }

    public enum Section: String, CaseIterable, Sendable {
        case attention = "Needs attention"
        case working = "Working"
        case unsent = "Unsent"
        case snoozed = "Snoozed"
        case settled = "Settled"
    }

    public enum Status: String, Sendable {
        case approval = "Needs approval"
        case input = "Needs input"
        case uncertain = "Check delivery"
        case failed = "Failed"
        case running = "Working"
        case draft = "Draft"
        case unread = "Unread"
        case completed = "Completed"
        case cancelled = "Stopped"
        case idle = "Idle"
        case unknown = "Unknown"

        public var section: Section {
            switch self {
            case .approval, .input, .uncertain, .failed: .attention
            case .running: .working
            case .draft: .unsent
            case .unread, .completed, .cancelled, .idle, .unknown: .settled
            }
        }
    }

    public let deviceID: UUID
    public let deviceName: String
    public let chat: ChatSummary
    public let provider: String?
    public let needsApproval, needsInput, unsent, uncertain: Bool
    public let sidebarStatus: String?
    public let updatedAt: Date?
    public var id: ID { ID(deviceID: deviceID, chatID: chat.id) }

    public init(deviceID: UUID, deviceName: String, chat: ChatSummary, provider: String? = nil,
                needsApproval: Bool = false, needsInput: Bool = false, unsent: Bool = false,
                uncertain: Bool = false, sidebarStatus: String? = nil) {
        self.deviceID = deviceID
        self.deviceName = deviceName
        self.chat = chat
        self.provider = provider
        self.needsApproval = needsApproval
        self.needsInput = needsInput
        self.unsent = unsent
        self.uncertain = uncertain
        self.sidebarStatus = sidebarStatus
        self.updatedAt = (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(chat.updatedAt))
            ?? (try? Date.ISO8601FormatStyle().parse(chat.updatedAt))
    }

    public var status: Status {
        if needsApproval { return .approval }
        if needsInput || sidebarStatus == "waiting_for_input" || chat.status == "waiting_for_input" {
            return .input
        }
        // A send with no receipt may already have arrived. Never label it as unsent.
        if uncertain { return .uncertain }
        if sidebarStatus == "running" { return .running }
        if sidebarStatus == "failed" || chat.status == "failed" || chat.status == "error" { return .failed }
        if chat.status == "running" { return .running }
        if unsent { return .draft }
        if sidebarStatus == "unread" { return .unread }
        if sidebarStatus == "completed" { return .completed }
        switch chat.status {
        case "completed": return .completed
        case "cancelled": return .cancelled
        case "idle", "": return .idle
        default: return .unknown
        }
    }

    /// Apply scope and search before sorting each bucket. Preserve the order
    /// received from the desktop when timestamps are missing or tied.
    public static func grouped(_ items: [InboxItem], snoozes: InboxSnoozes, now: Date,
                               deviceID: UUID? = nil, section: Section? = nil,
                               query: String = "") -> [Section: [InboxItem]] {
        var result: [Section: [InboxItem]] = [:]
        for item in items where deviceID == nil || deviceID == item.deviceID {
            let group: Section = snoozes.deadline(for: item.id, now: now) == nil
                ? item.status.section : .snoozed
            guard section == nil || section == group, query.isEmpty || item.matches(query) else { continue }
            result[group, default: []].append(item)
        }
        for key in Array(result.keys) {
            if key == .snoozed {
                result[key]?.sort {
                    (snoozes.deadline(for: $0.id, now: now) ?? .distantFuture) <
                    (snoozes.deadline(for: $1.id, now: now) ?? .distantFuture)
                }
            } else {
                result[key]?.sort { ($0.updatedAt ?? .distantPast) > ($1.updatedAt ?? .distantPast) }
            }
        }
        return result
    }

    public func matches(_ query: String) -> Bool {
        let fields = [chat.title, chat.project?.name, deviceName, provider, status.rawValue].compactMap { $0 }
        return query.split(whereSeparator: \.isWhitespace).allSatisfy { term in
            fields.contains { $0.localizedStandardContains(String(term)) }
        }
    }
}

/// Persist only local identifiers and deadlines. Offline computers can be
/// absent from a refresh, so prune by expiry or explicit removal only.
public struct InboxSnoozes: Codable, Sendable {
    private var until: [InboxItem.ID: Date] = [:]

    public init() {}

    public func deadline(for id: InboxItem.ID, now: Date = .now) -> Date? {
        guard let date = until[id], date > now else { return nil }
        return date
    }

    public mutating func set(_ date: Date?, for id: InboxItem.ID, now: Date = .now) {
        until[id] = date
        until = until.filter { $0.value > now }
    }

    public mutating func remove(deviceID: UUID) {
        until = until.filter { $0.key.deviceID != deviceID }
    }
}
