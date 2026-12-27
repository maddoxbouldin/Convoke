import Foundation
import Testing
import ConvokeNetworking
@testable import ConvokeRemote

private struct WorkbenchTestVault: CredentialStore {
    func read() throws -> Data? { nil }
    func save(_ data: Data) throws {}
    func clear() throws {}
}

@Test func recoverOnlyAnAffirmativeReceiptFromTheSameSession() async throws {
    let list = MockTransport.Step.reply(HTTPReply(status: 200, data: Data("""
        {"mode":"internet","scope":"workspace","deliveryReceipts":true,
         "chats":[{"id":"a","title":"Sample","status":"running","updatedAt":""}]}
        """.utf8)))
    let chat = MockTransport.Step.reply(HTTPReply(status: 200, data: Data("""
        {"chat":{"id":"a","title":"Sample","status":"running","updatedAt":"","canSteer":true,
                 "historyVersion":"\(String(repeating: "a", count: 43))","messages":[]}}
        """.utf8)))
    for accepted in [true, false] {
        let transport = MockTransport([list, list, chat, .failure(.networkConnectionLost),
            .reply(HTTPReply(status: 200, data: Data(#"{"pending":true}"#.utf8))),
            .reply(HTTPReply(status: 200, data: Data("""
            {"status":\(accepted ? 202 : 409),"data":{"accepted":\(accepted)}}
            """.utf8)))])
        let client = DesktopClient(transport: transport, credentials: WorkbenchTestVault(), cacheURL: nil, pause: { _ in })
        let invite = try Invitation("https://fixture.trycloudflare.com/remote/#key=" + String(repeating: "a", count: 43))
        try await client.pair(invite)
        try await client.refresh(chatID: "a")
        let operation = UUID()
        if accepted {
            try await client.send("test", chatID: "a", operationID: operation, steer: true)
            #expect(await client.delivery(of: operation) == .acknowledged)
        } else {
            await #expect(throws: ConnectionError.outcomeUnknown) {
                try await client.send("test", chatID: "a", operationID: operation, steer: true)
            }
            #expect(await client.delivery(of: operation) == .uncertain)
        }
        await #expect(throws: ConnectionError.duplicate) {
            try await client.send("test", chatID: "a", operationID: operation, steer: true)
        }
        #expect(await transport.methods == ["GET", "GET", "GET", "POST", "POST", "POST"])
    }
}

private func workbenchFixture(controls: Bool = true, advertised: Bool = true) async throws -> (DesktopBridge, MockTransport) {
    let catalog = """
    {"scope":"workspace","mode":"internet","workbench":\(advertised),"liveUpdates":\(advertised),
    "chats":[{"id":"test","title":"Test","updatedAt":"","status":"running"}]}
    """
    let transport = MockTransport([
        .reply(HTTPReply(status: 200, data: Data(catalog.utf8))),
        .reply(HTTPReply(status: 200, data: Data(#"{"status":"open"}"#.utf8))),
        .reply(HTTPReply(status: 200, data: Data(#"{"accepted":true}"#.utf8))),
        .reply(HTTPReply(status: 403))
    ])
    let invite = try DesktopInvite("https://fixture.trycloudflare.com/remote/#key=" + String(repeating: "a", count: 43))
    let bridge = try await DesktopBridge.connect(invite, trustedLAN: false, transport: transport, writes: controls)
    return (bridge, transport)
}

@Test func optionalWorkbenchRequiresBothConsents() async throws {
    for (writes, tools) in [(false, true), (true, false)] {
        let (bridge, transport) = try await workbenchFixture(controls: writes, advertised: tools)
        #expect(!bridge.allowsWorkbench && !bridge.allowsLiveUpdates)
        await #expect(throws: ConnectionError.forbidden) {
            let _: [String: String] = try await bridge.workbench("terminal", action: "open", chatID: "test", input: [String: String]())
        }
        await #expect(throws: ConnectionError.forbidden) {
            try await bridge.registerActivity(nil, background: false)
        }
        #expect(await transport.methods == ["GET"])
    }
}

@Test func workbenchChecksFeatureAndChatAndNeverReplaysWrites() async throws {
    let (bridge, transport) = try await workbenchFixture()
    func call(_ feature: String, _ chat: String) async throws -> [String: String] {
        try await bridge.workbench(feature, action: "status", chatID: chat, input: [String: String]())
    }
    await #expect(throws: ConnectionError.forbidden) { _ = try await call("terminal", "other") }
    await #expect(throws: ConnectionError.forbidden) { _ = try await call("../messages", "test") }
    let terminal = try await call("terminal", "test")
    #expect(terminal["status"] == "open")
    try await bridge.registerActivity(nil, background: true)
    await #expect(throws: ConnectionError.forbidden) { _ = try await call("git", "test") }
    #expect(await transport.methods == ["GET", "POST", "POST", "POST"])
}
