import Foundation

/// Unsent, authorized text intents only. Older desktops may lack receipt lookup.
/// A persisted dispatch fence is never converted back into a pending send.
struct PhoneOutbox: Codable, Equatable {
    enum Status: String, Codable {
        case waiting, held, sending, uncertain
    }

    struct Item: Codable, Equatable, Identifiable {
        let id: UUID
        let chatID: String
        let text: String
        var created: Date
        var status: Status
    }

    static let maximum = 30
    private(set) var items: [Item] = []
    var full: Bool { items.count >= Self.maximum }

    @discardableResult
    mutating func enqueue(_ text: String, chatID: String, now: Date = .now) -> Bool {
        guard !full, !chatID.isEmpty, text.utf16.count <= 20_000,
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        items.append(.init(id: UUID(), chatID: chatID, text: text, created: now, status: .waiting))
        return true
    }

    mutating func restore(allowed: Set<String>) {
        items.removeAll { !allowed.contains($0.chatID) }
        for index in items.indices {
            // A new pairing must never inherit authorization for pending sends.
            switch items[index].status {
            case .waiting: items[index].status = .held
            case .sending: items[index].status = .uncertain
            default: break
            }
        }
    }

    // A pending approval or lost receipt blocks later messages in this chat only.
    func next(excluding unavailable: Set<String>) -> Item? {
        var seen = unavailable
        return items.first { seen.insert($0.chatID).inserted && $0.status == .waiting }
    }

    func isCurrent(_ item: Item, now: Date = .now) -> Bool {
        let age = now.timeIntervalSince(item.created)
        return age >= 0 && age < 24 * 60 * 60 && item.status == .waiting
            && items.first(where: { $0.chatID == item.chatID }) == item
    }

    @discardableResult
    mutating func update(_ id: UUID, to status: Status?, now: Date = .now) -> Bool {
        guard let index = items.firstIndex(where: { $0.id == id }) else { return false }
        switch (items[index].status, status) {
        case (_, nil):
            items.remove(at: index)
        case (.waiting, .sending), (.waiting, .held), (.sending, .uncertain), (.sending, .held):
            if let status { items[index].status = status }
        case (.held, .waiting):
            items[index].created = now
            items[index].status = .waiting
        default: return false
        }
        return true
    }
}

/// Device-only, protected storage for explicitly saved computers. Avoid raw
/// chat IDs in filenames, credentials, finished history or attachment bytes.
@MainActor
final class OutboxDisk {
    struct Contents: Codable {
        var queue = PhoneOutbox()
        var messages: [String: String] = [:]
        var newChats: Data?
    }

    private static var owners = [UUID: (lease: UUID, flush: () -> Void)]()
    private let device: UUID
    private let owner = UUID()
    private let file: URL

    init(device: UUID, flush: @escaping () -> Void) {
        self.device = device
        file = Self.path(device)
        Self.owners[device]?.flush()
        Self.owners[device] = (owner, flush)
    }

    private static func path(_ device: UUID) -> URL {
        #if os(iOS)
        let directory = URL.applicationSupportDirectory
        #else
        let directory = FileManager.default.temporaryDirectory
        #endif
        return directory.appendingPathComponent("ConvokeOutbox", isDirectory: true)
            .appendingPathComponent(device.uuidString + ".json")
    }

    static func forget(_ device: UUID) {
        owners[device] = nil
        try? FileManager.default.removeItem(at: path(device))
    }

    func load() throws -> Contents {
        guard FileManager.default.fileExists(atPath: file.path) else { return Contents() }
        let data = try Data(contentsOf: file)
        return try JSONDecoder().decode(Contents.self, from: data)
    }

    func write(_ value: Contents) throws {
        guard Self.owners[device]?.lease == owner else { throw CancellationError() }
        var folder = file.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        #if os(iOS)
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try folder.setResourceValues(flags)
        #endif
        if value.queue.items.isEmpty && value.messages.isEmpty && value.newChats == nil {
            if FileManager.default.fileExists(atPath: file.path) {
                try FileManager.default.removeItem(at: file)
            }
            return
        }
        let data = try JSONEncoder().encode(value)
        #if os(iOS)
        try data.write(to: file, options: [.atomic, .completeFileProtection])
        #else
        try data.write(to: file, options: .atomic)
        #endif
    }
}
