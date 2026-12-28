import Foundation
import Testing
import ConvokeNetworking
@testable import ConvokeRemote

private final class LibraryTestVault: CredentialStore, @unchecked Sendable {
    private let lock = NSLock()
    private var bytes: Data?
    private var rejectClear = false

    init(_ bytes: Data? = nil) { self.bytes = bytes }
    func read() -> Data? { lock.withLock { bytes } }
    func save(_ data: Data) { lock.withLock { bytes = data } }
    func failNextClear() { lock.withLock { rejectClear = true } }
    func clear() throws {
        try lock.withLock {
            if rejectClear {
                rejectClear = false
                throw ConnectionError.storage
            }
            bytes = nil
        }
    }
}

private func testInvite(_ origin: String = "https://studio.example.ts.net:8443",
                        letter: String = "a", chat: String? = nil) throws -> DesktopInvite {
    try DesktopInvite(origin + "/remote/#key=" + String(repeating: letter, count: 43)
                      + (chat.map { "&chat=" + $0 } ?? ""))
}

@Test func libraryPreservesDeviceAndScopeAcrossRotationAndRelaunch() async throws {
    let vault = LibraryTestVault(), old = LibraryTestVault()
    let library = DesktopLibrary(vault: vault, legacy: old)
    let first = try await library.save(testInvite(), name: "Office")
    let chat = try await library.save(testInvite(chat: "private-chat"), name: "Private")
    let rotated = try testInvite(letter: "b")
    let reopened = DesktopLibrary(vault: vault, legacy: old)
    let refreshed = try await reopened.save(rotated, name: "")
    #expect(first == refreshed)
    let credential = try await library.invite(for: first.id)
    #expect(credential.link == rotated.link)
    await #expect(throws: ConnectionError.duplicate) {
        try await reopened.save(rotated, name: "Other", replacing: chat.id)
    }
    let moved = try await reopened.save(testInvite("https://new-host.example.ts.net:8443"), name: "", replacing: first.id)
    #expect(moved.id == first.id && moved.origin != first.origin)
    try await library.rename(first.id, name: "Office PC")
    let rows = try await reopened.list()
    #expect(rows.map(\.name) == ["Office PC", "Private"])
    try await reopened.forget(chat.id)
    await #expect(throws: ConnectionError.stale) { try await library.invite(for: chat.id) }
    await #expect(throws: ConnectionError.stale) {
        try await library.save(rotated, name: "", replacing: chat.id)
    }
    try await library.forget(first.id)
    #expect(vault.read() == nil)
}

@Test func migrationRetriesAfterInterruptedLegacyCleanup() async throws {
    let vault = LibraryTestVault(), legacy = LibraryTestVault(Data(try testInvite().link.utf8))
    let library = DesktopLibrary(vault: vault, legacy: legacy)
    legacy.failNextClear()
    await #expect(throws: ConnectionError.storage) { try await library.list() }
    let committed = vault.read()
    #expect(committed != nil && legacy.read() != nil)
    let rows = try await library.list()
    #expect(rows.count == 1 && rows.first?.name == "studio")
    #expect(vault.read() == committed && legacy.read() == nil)
    let migrated = try #require(rows.first)
    try await library.forget(migrated.id)
    #expect(try await library.list().isEmpty)
}

@Test func severalInternetComputersCanBeSaved() async throws {
    let library = DesktopLibrary(vault: LibraryTestVault(), legacy: LibraryTestVault())
    let first = try await library.save(testInvite("https://first.trycloudflare.com"), name: "")
    let second = try await library.save(testInvite("https://second.trycloudflare.com", letter: "b"), name: "Laptop")
    #expect(try await library.list().map(\.name) == ["Computer 1", "Laptop"])
    let renewed = try await library.save(testInvite("https://third.trycloudflare.com", letter: "c"), name: "", replacing: first.id)
    #expect(renewed.id == first.id && renewed.name == "Computer 1" && second.id != first.id)
    #expect(try await library.list().count == 2)
}

@Test func localLinksAreNeverPersisted() async throws {
    let invite = try testInvite("http://192.168.1.10:55000")
    let vault = LibraryTestVault(), legacy = LibraryTestVault(Data(invite.link.utf8))
    let library = DesktopLibrary(vault: vault, legacy: legacy)
    #expect(try await library.list().isEmpty)
    await #expect(throws: ConnectionError.invalidInvitation) {
        try await library.save(invite, name: "")
    }
    #expect(legacy.read() == nil && vault.read() == nil)
}

@Test func presenceChecksFreshAuthenticatedDirectoryWithoutChangingSavedDevice() async throws {
    let invite = try testInvite()
    let vault = LibraryTestVault(), legacy = LibraryTestVault()
    let library = DesktopLibrary(vault: vault, legacy: legacy)
    _ = try await library.save(invite, name: "Studio")
    let before = vault.read()
    let body = Data(#"{"chats":[],"mode":"internet","scope":"workspace"}"#.utf8)
    let transport = MockTransport([.reply(HTTPReply(status: 200, data: body)),
                                   .reply(HTTPReply(status: 200, data: body, phone: false)),
                                   .reply(HTTPReply(status: 401)), .reply(HTTPReply(status: 403))])
    try await DesktopBridge.probe(invite, transport: transport)
    await #expect(throws: ConnectionError.invalidResponse) { try await DesktopBridge.probe(invite, transport: transport) }
    await #expect(throws: ConnectionError.expired) { try await DesktopBridge.probe(invite, transport: transport) }
    await #expect(throws: ConnectionError.forbidden) { try await DesktopBridge.probe(invite, transport: transport) }
    #expect(await transport.methods == Array(repeating: "GET", count: 4))
    #expect(before == vault.read())
}

@Test func inboxProbeRetainsWorkerAttentionWithoutChangingLeadStatus() async throws {
    let body = Data(#"{"chats":[{"id":"chat1","title":"Example","status":"completed","sidebarStatus":"waiting_for_input","updatedAt":""},{"id":"chat2","title":"Older desktop","status":"running","updatedAt":""}],"mode":"internet","scope":"workspace"}"#.utf8)
    let transport = MockTransport([.reply(HTTPReply(status: 200, data: body))])
    let rows = try await DesktopBridge.probe(testInvite(), transport: transport)
    #expect(rows.map { $0.status } == ["completed", "running"])
    #expect(rows.map { $0.sidebarStatus } == ["waiting_for_input", nil])
    #expect(await transport.methods == ["GET"])
}

@Test func workspaceRemainsAvailableIfChatHintDisappears() async throws {
    let hinted = try testInvite(chat: "removed")
    let body = Data(#"{"chats":[],"mode":"internet","scope":"workspace"}"#.utf8)
    try await DesktopBridge.probe(hinted, transport: MockTransport([.reply(HTTPReply(status: 200, data: body))]))
}

@Test func staleChatAndSlowProbeDoNotCountAsOnline() async throws {
    let invite = try testInvite(chat: "removed")
    let body = Data(#"{"chats":[],"mode":"internet"}"#.utf8)
    let transport = MockTransport([.reply(HTTPReply(status: 200, data: body)), .suspend])
    await #expect(throws: ConnectionError.stale) { try await DesktopBridge.probe(invite, transport: transport) }
    await #expect(throws: ConnectionError.timeout) {
        try await DesktopBridge.probe(invite, transport: transport, timeout: .milliseconds(50))
    }
}
