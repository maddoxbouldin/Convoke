import Testing
import Foundation
import ConvokeDomain
import ConvokeMocks
import ConvokeRemote

@Test func negotiationFailsClosed() {
    for version: Int? in [nil, 0, 2] {
        let caps = Capabilities(version: version, advertised: Capability.allCases.map(\.rawValue))
        for feature in Capability.allCases { #expect(!caps.supports(feature)) }
    }
    #expect(!Capabilities(version: 1, advertised: nil).supports(.readChat))
}

@Test func partialSupportIsEnforced() async throws {
    let caps = Capabilities(version: 1, advertised: ["listChats", "listChats", "future", "sendMessage "])
    let client = MockConvokeClient(capabilities: caps)
    let chats = try await client.listChats()
    let id = try #require(chats.first?.id)
    await #expect(throws: ConvokeError.unsupported(.readChat)) { try await client.chat(id: id) }
    await #expect(throws: ConvokeError.unsupported(.sendMessage)) { try await client.send("hello", chatID: id) }
    await #expect(throws: ConvokeError.unsupported(.stopRun)) { try await client.stop(chatID: id, runID: "run-1") }
    await #expect(throws: ConvokeError.unsupported(.resolveApproval)) { try await client.pending(chatID: id) }
}

@Test func sendPersistsOnlyInItsSession() async throws {
    let client = MockConvokeClient()
    try await client.send("  hello 🌎\n", chatID: "welcome")
    let after = try await client.chat(id: "welcome")
    #expect(after.messages.count == 2)
    #expect(after.messages.last?.text == "hello 🌎")
    #expect(after.messages.last?.role == .user)
    let fresh = try await MockConvokeClient().chat(id: "welcome")
    #expect(fresh.messages.count == 1)
}

@Test func rawUTF16LimitPrecedesTrimming() async throws {
    let client = MockConvokeClient()
    let limit = String(repeating: "🌎", count: 10_000)
    try await client.send(limit, chatID: "welcome")
    await #expect(throws: ConvokeError.tooLong) { try await client.send(" " + limit, chatID: "welcome") }
    await #expect(throws: ConvokeError.emptyMessage) { try await client.send(" \n", chatID: "welcome") }
    await #expect(throws: ConvokeError.chatNotFound) { try await client.send("x", chatID: "missing") }
    let after = try await client.chat(id: "welcome")
    #expect(after.messages.count == 2)
}

@Test func stopRequiresCurrentRun() async throws {
    let client = MockConvokeClient()
    let initial = try await client.chat(id: "welcome")
    let run = try #require(initial.stopRunId)
    await #expect(throws: ConvokeError.staleRun) { try await client.stop(chatID: "welcome", runID: "old") }
    try await client.stop(chatID: "welcome", runID: run)
    let stopped = try await client.chat(id: "welcome")
    #expect(!stopped.canStop)
    await #expect(throws: ConvokeError.staleRun) { try await client.stop(chatID: "welcome", runID: run) }
}

@Test func recordedDesktopSession() throws {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../Contracts/v1/session.json")
    let fixture = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: root)) as? [String: Any])
    func data(_ name: String) throws -> Data { try JSONSerialization.data(withJSONObject: fixture[name] as Any) }
    let index = try data("list")
    let session = try DesktopV1(index: index)
    let full = try session.decode(data("detail"), requestedID: "sample")
    let delta = try data("delta")
    let cached = try session.decode(delta, requestedID: "sample", cached: full)
    #expect(cached.detail.messages.first?.text == "Hello")
    #expect(!cached.capabilities.supports(.resolveApproval))
    #expect(throws: ConvokeError.incompatible) { try DesktopV1(index: index).decode(delta, requestedID: "sample", cached: full) }
    #expect(throws: ConvokeError.incompatible) { try session.decode(delta, requestedID: "other", cached: full) }
}

@Test func runtimeGrantsAreScoped() throws {
    let index = Data(#"{"mode":"lan","chats":[{"id":"a","title":"A","updatedAt":"","status":"running"}]}"#.utf8)
    let session = try DesktopV1(index: index)
    func grants(_ status: String, _ run: String, _ allowed: Bool) throws -> Capabilities {
        let json = #"""
        {"chat":{"id":"a","title":"A","updatedAt":"","status":"\#(status)","historyVersion":"v","messages":[],
        "canStop":true,"stopRunId":"\#(run)","canChangeModel":true,"permissions":{"granted":\#(allowed),
        "approvals":[{"id":"p","title":"A","agent":"a","details":"","justification":""}]}}}
        """#
        return try session.decode(Data(json.utf8), requestedID: "a").capabilities
    }
    let granted = try grants("running", "r", true)
    #expect(granted.supports(.resolveApproval))
    #expect(granted.supports(.stopRun))
    #expect(!granted.supports(.changeModel))
    let revoked = try grants("running", "r/invalid", false)
    #expect(!revoked.supports(.stopRun))
    #expect(!revoked.supports(.resolveApproval))
    let unknown = try grants("future", "r", true)
    #expect(!unknown.supports(.sendMessage))
    #expect(!unknown.supports(.resolveApproval))
}

@Test func duplicateIntentAndStaleApproval() async throws {
    let client = MockConvokeClient(capabilities: .init(version: 1, advertised: ["sendMessage", "resolveApproval"]))
    let intent = UUID()
    try await client.send("test", chatID: "welcome", operationID: intent)
    await #expect(throws: ConvokeError.duplicate) {
        try await client.send("test", chatID: "welcome", operationID: intent)
    }
    let pending = try await client.pending(chatID: "welcome")
    let first = try #require(pending.first)
    try await client.decide(.deny, approval: first, chatID: "welcome")
    await #expect(throws: ConvokeError.staleApproval) {
        try await client.decide(.allow, approval: first, chatID: "welcome")
    }
}

@Test func projectOrderAndChatIsolation() async throws {
    let client = MockConvokeClient()
    let sections = ChatSection.grouped(try await client.listChats())
    #expect(sections.map(\.id) == ["starter", "mobile", nil])
    #expect(sections.map { $0.chats.map(\.id) } == [["welcome", "plan"], ["notes"], ["ideas"]])
    try await client.send("Draft", chatID: "notes")
    let notes = try await client.chat(id: "notes")
    #expect(notes.messages.map(\.text) == ["Draft"])
    #expect(!notes.canStop)
    await #expect(throws: ConvokeError.staleRun) { try await client.stop(chatID: "notes", runID: "run-1") }
    let welcome = try await client.chat(id: "welcome")
    #expect(welcome.messages.count == 1)
    #expect(welcome.canStop)
}

@Test func projectIdentityAndLegacyFallback() throws {
    #expect(ChatSection.grouped([]).isEmpty)
    let rows = ["p1", "p2", ""].map {
        ChatSummary(id: "chat" + $0, title: "A", status: "idle", updatedAt: "",
                    project: DesktopProject(id: $0, name: "Same"))
    }
    #expect(ChatSection.grouped(rows).map(\.id) == ["p1", "p2", nil])
    let index = Data(#"""
    {"mode":"lan","scope":"workspace","projects":[{"id":"p1","name":"A"}],
     "chats":[{"id":"a","title":"A","updatedAt":"","status":"idle"}]}
    """#.utf8)
    let session = try DesktopV1(index: index)
    #expect(ChatSection.grouped(session.chats).map(\.id) == [nil])
}

@Test func modelChangeRequiresExplicitPermission() throws {
    let index = Data(#"{"mode":"lan","chats":[{"id":"a","title":"A","updatedAt":"","status":"idle"}]}"#.utf8)
    let session = try DesktopV1(index: index)
    for field in ["", ",\"canChangeModel\":false", ",\"canChangeModel\":true"] {
        let detail = Data(#"""
        {"chat":{"id":"a","title":"A","updatedAt":"","status":"idle","historyVersion":"v","messages":[]\#(field)}}
        """#.utf8)
        let snapshot = try session.decode(detail, requestedID: "a")
        #expect(snapshot.capabilities.supports(.changeModel) == field.hasSuffix("true"))
    }
}
