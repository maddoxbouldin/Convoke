import Foundation
import ConvokeNetworking

public struct SavedDesktop: Identifiable, Sendable, Equatable {
    public let id: UUID
    public let name: String
    public let origin: URL
}

/// Device credentials live together in one device-only Keychain item so replacing
/// or forgetting a pairing cannot leave a mismatched index and bearer.
public actor DesktopLibrary {
    private struct Record: Codable {
        let id: UUID
        var name: String
        let link: String

        func invite() throws -> DesktopInvite {
            guard let invite = try? DesktopInvite(link), invite.canBeSaved else {
                throw ConnectionError.storage
            }
            return invite
        }

        func desktop() throws -> SavedDesktop {
            SavedDesktop(id: id, name: name, origin: try invite().origin)
        }
    }

    // All instances in this process share the same Keychain item.
    private static let lock = NSLock()
    private let vault: any CredentialStore
    private let legacy: any CredentialStore

    public init() {
        vault = KeychainStore(service: "Convoke.DesktopLibrary.v1")
        legacy = DesktopInvite.vault
    }

    init(vault: any CredentialStore, legacy: any CredentialStore) {
        self.vault = vault
        self.legacy = legacy
    }

    public func list() throws -> [SavedDesktop] {
        try Self.lock.withLock { try records().map { try $0.desktop() } }
    }

    public func invite(for id: UUID) throws -> DesktopInvite {
        try Self.lock.withLock {
            guard let record = try records().first(where: { $0.id == id }) else { throw ConnectionError.stale }
            return try record.invite()
        }
    }

    @discardableResult
    public func save(_ invite: DesktopInvite, name: String, replacing id: UUID? = nil) throws -> SavedDesktop {
        guard invite.canBeSaved else { throw ConnectionError.invalidInvitation }
        let label = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return try Self.lock.withLock {
            var current = try records()
            let duplicate = try matching(invite, in: current)
            let target: Int?
            if let id {
                guard let index = current.firstIndex(where: { $0.id == id }) else { throw ConnectionError.stale }
                guard duplicate == nil || duplicate == index else { throw ConnectionError.duplicate }
                target = index
            } else {
                target = duplicate
            }
            let previous = target.map { current[$0] }
            let record = Record(id: previous?.id ?? UUID(),
                                name: label.isEmpty ? previous?.name ?? defaultName(invite, after: current.count) : label,
                                link: invite.link)
            if let target { current[target] = record } else { current.append(record) }
            try store(current)
            return try record.desktop()
        }
    }

    public func rename(_ id: UUID, name: String) throws {
        let label = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !label.isEmpty else { throw ConnectionError.invalidInput }
        try Self.lock.withLock {
            var current = try records()
            guard let index = current.firstIndex(where: { $0.id == id }) else { throw ConnectionError.stale }
            current[index].name = label
            try store(current)
        }
    }

    public func forget(_ id: UUID) throws {
        try Self.lock.withLock {
            var current = try records()
            guard let index = current.firstIndex(where: { $0.id == id }) else { return }
            current.remove(at: index)
            try store(current)
        }
    }

    private func defaultName(_ invite: DesktopInvite, after count: Int = 0) -> String {
        // An Internet address is random words, so number those computers instead.
        guard invite.isPrivateNetwork else { return "Computer \(count + 1)" }
        return invite.origin.host?.components(separatedBy: ".").first ?? "Desktop"
    }

    private func matching(_ invite: DesktopInvite, in records: [Record]) throws -> Int? {
        try records.firstIndex {
            let stored = try $0.invite()
            // The parser requires HTTPS and port 8443 for every saved Tailscale host.
            return stored.origin.host == invite.origin.host && stored.chatID == invite.chatID
        }
    }

    private func store(_ records: [Record]) throws {
        if records.isEmpty { try vault.clear() }
        else { try vault.save(JSONEncoder().encode(records)) }
    }

    private func records() throws -> [Record] {
        var records: [Record] = []
        if let data = try vault.read() {
            guard let decoded = try? JSONDecoder().decode([Record].self, from: data) else {
                throw ConnectionError.storage
            }
            records = decoded
        }
        guard let data = try legacy.read() else { return records }
        if let link = String(data: data, encoding: .utf8), let invite = try? DesktopInvite(link),
           invite.isPrivateNetwork, try matching(invite, in: records) == nil {
            records.append(Record(id: UUID(), name: defaultName(invite), link: link))
            try store(records)
        }
        // Clearing comes last. A failed migration can retry without replacing newer credentials.
        try legacy.clear()
        return records
    }
}
