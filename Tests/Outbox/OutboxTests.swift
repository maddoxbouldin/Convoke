import ConvokeDomain
import ConvokeRemote
import Foundation

private actor Fixture: ConvokeClient, ApprovalService {
    let row = ChatSummary(id: "alpha", title: "Synthetic", status: "idle", updatedAt: "")
    let capabilities = Capabilities(version: 1, advertised: ["readChat", "listChats", "sendMessage"])
    var online = false
    var authorized = true
    var loseReceipt = false
    var submissions: [UUID] = []

    func connect(authorized: Bool = true, loseReceipt: Bool = false) {
        online = true
        self.authorized = authorized
        self.loseReceipt = loseReceipt
    }
    func listChats() -> [ChatSummary] { [row] }
    func chat(id: String) throws -> ChatDetail {
        guard id == row.id else { throw ConvokeError.chatNotFound }
        guard online else { throw DesktopConnectionError.offline }
        return ChatDetail(summary: row, messages: [], canSend: authorized)
    }
    func send(_ text: String, chatID: String, operationID: UUID) throws {
        precondition(online && authorized && chatID == row.id)
        submissions.append(operationID)
        if loseReceipt { throw DesktopConnectionError.outcomeUnknown }
    }
    func stop(chatID: String, runID: String) { fatalError() }
    func pending(chatID: String) -> [Approval] { [] }
    func decide(_ decision: Decision, approval: Approval, chatID: String) { fatalError() }
}

@main
@MainActor
struct OutboxTests {
    static func main() async throws {
        var queue = PhoneOutbox()
        precondition(!queue.enqueue(" ", chatID: "A"))
        precondition(!queue.enqueue(String(repeating: "x", count: 20_001), chatID: "A"))
        precondition(queue.enqueue("first", chatID: "A"))
        precondition(queue.enqueue("second", chatID: "A"))
        precondition(queue.enqueue("other desktop work", chatID: "B"))
        let first = queue.items[0]
        precondition(!queue.isCurrent(first, now: first.created.addingTimeInterval(86_400)))
        precondition(queue.update(first.id, to: .sending))
        precondition(queue.next(excluding: [])?.chatID == "B")
        let encoded = try JSONEncoder().encode(queue)
        var restored = try JSONDecoder().decode(PhoneOutbox.self, from: encoded)
        restored.restore(allowed: ["A"])
        precondition(restored.items.map(\.status) == [.uncertain, .held])
        precondition(!restored.update(first.id, to: .waiting))
        precondition(restored.next(excluding: []) == nil)
        precondition(restored.update(restored.items[1].id, to: .waiting))
        precondition(restored.next(excluding: []) == nil)
        precondition(restored.update(first.id, to: nil))
        precondition(restored.next(excluding: [])?.text == "second")
        while !queue.full { precondition(queue.enqueue("append", chatID: "B")) }
        precondition(!queue.enqueue("overflow", chatID: "A"))
        precondition(queue.update(queue.items.last!.id, to: nil))
        precondition(!queue.full)

        let id = UUID()
        defer { OutboxDisk.forget(id) }
        let fixture = Fixture()
        let directory = WorkspaceState(chats: [fixture.row], projects: [], isWorkspace: true, canWrite: true)
        let session = ChatSession(client: fixture, directory: directory, outboxDevice: id, allowOffline: true) { fatalError() }
        let shelf = NewChatDraft()
        session.restoreDrafts(shelf)
        shelf.text = "Remember me"
        shelf.model = ModelSelection(provider: "test", model: "test", reasoningMode: "low")
        precondition(shelf.start())
        shelf.text = "Second draft"
        session.open(.chat("alpha"))
        for _ in 1...100 where !session.failed { try await Task.sleep(for: .milliseconds(10)) }
        precondition(session.offlineComposer(in: "alpha"))
        session.editOffline("Cancel me", in: "alpha")
        precondition(session.queueOffline("Cancel me", in: "alpha"))
        session.changeOutbox(session.outbox.items[0], resume: false)
        precondition(session.outboxCount == 0)
        for text in ["one", "two", "three"] {
            session.editOffline(text, in: "alpha")
            precondition(session.queueOffline(text, in: "alpha"))
        }
        session.editOffline("Unsent text", in: "alpha")
        session.pause(.chat("alpha"))
        precondition(session.saveNow())
        let ids = session.outbox.items.map(\.id)
        await session.drainOutbox { true }
        precondition(session.outbox.items.first?.status == .waiting)
        await fixture.connect()
        await session.drainOutbox { false }
        precondition(session.outboxCount == 3)
        await session.drainOutbox { true }
        precondition(session.outboxCount == 2)
        await fixture.connect(loseReceipt: true)
        await session.drainOutbox { true }
        await session.drainOutbox { true }
        let submissions = await fixture.submissions
        precondition(submissions == Array(ids.prefix(2)))
        precondition(session.outbox.items.map(\.status) == [.uncertain, .waiting])

        let reopened = ChatSession(client: fixture, directory: directory, outboxDevice: id, allowOffline: true) { fatalError() }
        let secondShelf = NewChatDraft()
        reopened.restoreDrafts(secondShelf)
        precondition(reopened.draft(in: "alpha") == "Unsent text")
        precondition(secondShelf.text == "Second draft")
        precondition(secondShelf.saved.first?.text == "Remember me")
        precondition(secondShelf.saved.first?.model?.reasoningMode == "low")
        precondition(reopened.outbox.items.map(\.status) == [.uncertain, .held])
        precondition(!session.saveNow())
        reopened.changeOutbox(reopened.outbox.items[0], resume: false)
        reopened.changeOutbox(reopened.outbox.items[0], resume: true)
        await fixture.connect(authorized: false)
        await reopened.drainOutbox { true }
        precondition(reopened.outbox.items.first?.status == .held)
        let final = await fixture.submissions
        precondition(final == submissions)
        OutboxDisk.forget(id)
        precondition(!reopened.saveNow())
        print("Outbox queue, permissions, cancellation, duplicate prevention, draft storage and recovery passed")
    }
}
