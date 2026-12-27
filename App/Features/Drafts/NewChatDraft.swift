import ConvokeDomain
import Foundation
import Observation

/// Owned by a single connected NativeChatShell. Only editable messages can
/// move to the shelf, so an ambiguous receipt stays with the active draft.
@MainActor @Observable
final class NewChatDraft {
    enum Delivery: Equatable { case ready, sending(UUID), uncertain(UUID) }

    struct Entry: Identifiable, Equatable {
        let id = UUID()
        var name: String?
        var text = ""
        var projectID: String?
        var model: ModelSelection?
        var selectedLabel: String?
        var attachment: ChatSession.Attachment?

        var isEmpty: Bool {
            text.isEmpty && projectID == nil && model == nil && attachment == nil && name == nil
        }

        var title: String {
            if let name { return name }
            let preview = String(text.prefix(80)).trimmingCharacters(in: .whitespacesAndNewlines)
            if !preview.isEmpty { return preview }
            return attachment?.name ?? "Untitled draft"
        }
    }

    private(set) var active = Entry() { didSet { persist?(false) } }
    var delivery = Delivery.ready { didSet { persist?(true) } }
    private(set) var saved: [Entry] = [] { didSet { persist?(false) } }
    @ObservationIgnored var persist: ((Bool) -> Void)?

    // Never restore a missing attachment as a text-only message. Successful
    // sends remove the active entry. A lost receipt always requires review.
    private struct Backup: Codable {
        struct TextEntry: Codable {
            let name: String?
            let text: String
            let projectID: String?
            let provider, model, reasoning, tier, label: String?

            init?(_ entry: Entry) {
                guard !entry.isEmpty, entry.attachment == nil, entry.text.utf16.count <= 20_000 else { return nil }
                name = entry.name
                text = entry.text
                projectID = entry.projectID
                provider = entry.model?.provider
                model = entry.model?.model
                reasoning = entry.model?.reasoningMode
                tier = entry.model?.serviceTier
                label = entry.selectedLabel
            }

            var value: Entry {
                var item = Entry(name: name, text: text, projectID: projectID)
                if let provider, let model {
                    item.model = ModelSelection(provider: provider, model: model, reasoningMode: reasoning, serviceTier: tier)
                    item.selectedLabel = label
                }
                return item
            }
        }
        let active: TextEntry?
        let saved: [TextEntry]
        let unconfirmed: UUID?
    }

    func backup() throws -> Data? {
        let current = Backup.TextEntry(active)
        let shelf = saved.compactMap(Backup.TextEntry.init)
        guard current != nil || !shelf.isEmpty else { return nil }
        let uncertain: UUID?
        switch delivery {
        case .ready: uncertain = nil
        case .sending(let id), .uncertain(let id): uncertain = id
        }
        return try JSONEncoder().encode(Backup(active: current, saved: shelf, unconfirmed: uncertain))
    }

    func restore(from data: Data) throws {
        guard !hasDrafts, delivery == .ready else { return }
        let backup = try JSONDecoder().decode(Backup.self, from: data)
        saved = backup.saved.prefix(7).map(\.value)
        if let current = backup.active {
            active = current.value
            if let id = backup.unconfirmed { delivery = .uncertain(id) }
        }
    }

    // Ignore late editor updates while a send is in flight or awaiting review.
    var text: String {
        get { active.text }
        set { if delivery == .ready { active.text = newValue } }
    }
    var projectID: String? {
        get { active.projectID }
        set { if delivery == .ready { active.projectID = newValue } }
    }
    var model: ModelSelection? {
        get { active.model }
        set { if delivery == .ready { active.model = newValue } }
    }
    var selectedLabel: String? {
        get { active.selectedLabel }
        set { if delivery == .ready { active.selectedLabel = newValue } }
    }
    var attachment: ChatSession.Attachment? {
        get { active.attachment }
        set { if delivery == .ready { active.attachment = newValue } }
    }

    var draftCount: Int { saved.count + (active.isEmpty ? 0 : 1) }
    var hasDrafts: Bool { draftCount > 0 }
    var isFull: Bool { saved.count >= 7 }
    var canSwitch: Bool {
        guard delivery == .ready, active.text.utf16.count <= 20_000 else { return false }
        guard let attachment = active.attachment else { return true }
        return (1...AttachmentLimits.maxBytes).contains(attachment.data.count)
    }

    @discardableResult
    func start(projectID: String? = nil) -> Bool {
        guard canSwitch else { return false }
        if !active.isEmpty {
            guard !isFull else { return false }
            saved.insert(active, at: 0)
        }
        active = Entry(projectID: projectID)
        return true
    }

    func resume(_ id: UUID) -> Bool {
        guard canSwitch, let index = saved.firstIndex(where: { $0.id == id }) else { return false }
        // Switching at capacity reuses the resumed draft's slot.
        let next = saved.remove(at: index)
        if !active.isEmpty { saved.insert(active, at: 0) }
        active = next
        return true
    }

    func rename(_ id: UUID, to proposed: String) {
        guard delivery == .ready, let name = ManagementInput.title(proposed) else { return }
        if id == active.id {
            active.name = name
        } else if let index = saved.firstIndex(where: { $0.id == id }) {
            saved[index].name = name
        }
    }

    func discard(_ id: UUID) {
        guard delivery == .ready else { return }
        if id == active.id { active = Entry() }
        else { saved.removeAll { $0.id == id } }
    }

    func reset() {
        active = Entry()
        delivery = .ready
    }
}
