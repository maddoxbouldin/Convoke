import Foundation
import Testing
import ConvokeDomain
import ConvokeNetworking
@testable import ConvokeRemote

private actor ArtifactHTTP: HTTPTransport {
    enum Change {
        case none, diff, missing, moved, renamed, replaced, unsigned, wrongOrigin, invalidHandle, revoked, unknownScope
    }

    private let lan: Bool
    private var change = Change.none
    private var delay: Duration = .zero
    private(set) var downloads = 0
    private(set) var reads = 0

    init(lan: Bool) { self.lan = lan }

    func update(_ change: Change, delay: Duration = .zero) {
        self.change = change
        self.delay = delay
    }

    func send(_ request: URLRequest, limit: Int) async throws -> HTTPReply {
        let base = "/remote/api/chats"
        let host = lan ? "192.168.1.10" : "files.trycloudflare.com"
        guard request.httpMethod == "GET", let url = request.url, url.host == host,
              url.scheme == (lan ? "http" : "https"), url.query == nil, url.fragment == nil
        else { throw ConnectionError.invalidInput }
        let authenticated = request.value(forHTTPHeaderField: "Authorization") != nil
        let handle = "0-0-" + String(repeating: "a", count: 22) + "-"
            + String(repeating: change == .replaced ? "c" : "b", count: 43)
        let path = base + "/chat/artifacts/" + handle
        if url.path == path {
            downloads += 1
            guard !authenticated, !lan, limit == 32 * 1024 * 1024 else { throw ConnectionError.invalidInput }
            try await Task.sleep(for: delay)
            return HTTPReply(status: 200, data: Data([0, 42, 255]), mime: "application/octet-stream")
        }
        reads += 1
        guard authenticated else { throw ConnectionError.invalidInput }
        if change == .revoked { return HTTPReply(status: 401) }
        var chat: [String: Any] = ["id": "chat", "title": "Test", "updatedAt": "", "status": "idle"]
        func json(_ object: [String: Any]) throws -> HTTPReply {
            HTTPReply(status: 200, data: try JSONSerialization.data(withJSONObject: object))
        }
        if url.path == base {
            var list: [String: Any] = ["mode": lan ? "lan" : "internet", "chats": [chat]]
            if change == .unknownScope { list["scope"] = "unknown" }
            return try json(list)
        }
        if change == .diff && url.path == base + "/chat/changes/turn" {
            return try json(["runId": "turn", "changes": [
                ["path": "example.swift", "action": "edited", "patch": "@@ -1 +1 @@\n-old\n+new", "truncated": false]
            ]])
        }
        guard url.path == base + "/chat" else { throw ConnectionError.invalidInput }
        var item = ["id": change == .invalidHandle ? "invalid" : handle, "kind": "file",
                    "name": change == .renamed ? "changed.txt" : "Report.pdf"]
        if change != .unsigned {
            item["url"] = change == .wrongOrigin ? "https://invalid.example/file" : path
        }
        chat["historyVersion"] = String(repeating: "h", count: 43)
        var message: [String: Any] = ["id": change == .moved ? "other" : "message",
                                      "role": "assistant", "text": "", "createdAt": "", "artifacts": [item]]
        if change == .diff {
            message["runId"] = "turn"
            chat["permissions"] = ["accessMode": "ask", "granted": true, "approvals": []]
            let file: [String: Any] = ["action": "edited", "path": "example.swift", "added": 1, "removed": 1]
            let event: [String: Any] = ["type": "command_activity", "commandId": "1", "files": [file]]
            let turn: [String: Any] = ["id": "turn", "agentId": "lead", "status": "completed",
                "events": [event, event], "modelDisplay": ["provider": "Codex", "model": "Astra", "reasoning": "Medium"],
                "tokenTotals": ["main": 32, "workers": 4]]
            chat["turns"] = ["turn": turn]
        }
        chat["messages"] = change == .missing ? [] : [message]
        return try json(["chat": chat])
    }
}

private func paired(lan: Bool = false, initial: ArtifactHTTP.Change = .none) async throws
    -> (DesktopBridge, ArtifactHTTP, ChatArtifact) {
    let server = ArtifactHTTP(lan: lan)
    let origin = lan ? "http://192.168.1.10:55000" : "https://files.trycloudflare.com"
    let invite = try DesktopInvite(origin + "/remote/#key=" + String(repeating: "a", count: 43))
    await server.update(initial)
    let bridge = try await DesktopBridge.connect(invite, trustedLAN: lan, transport: server, writes: false)
    let state = try await bridge.desktopState(chatID: "chat", agentID: nil)
    return (bridge, server, try #require(state.detail.messages.first?.artifacts.first))
}

struct ArtifactExportTests {
    @Test func recordedChanges() async throws {
        let (bridge, server, _) = try await paired(initial: .diff)
        let state = try await bridge.desktopState(chatID: "chat", agentID: nil)
        let turn = try #require(state.detail.messages.first?.turn)
        #expect(turn.changes.count == 1)
        #expect(turn.modelDisplay?.provider == "Codex")
        #expect(turn.tokenTotals?.main == 32)
        let rows = try await bridge.changes(chatID: "chat", runID: turn.id)
        #expect(rows.first?.patch == "@@ -1 +1 @@\n-old\n+new")
        await server.update(.none)
        await #expect(throws: DesktopActionError.rejected) {
            try await bridge.changes(chatID: "chat", runID: turn.id)
        }
    }

    @Test func readOnlyHTTPS() async throws {
        let (bridge, server, item) = try await paired()
        #expect(bridge.allowsFileDownloads)
        #expect(item.exportFilename == "Report.pdf")
        #expect(item.id.count == 64)
        let service: any ArtifactService = bridge
        let bytes = try await service.download(item, chatID: "chat", messageID: "message")
        #expect(bytes == Data([0, 42, 255]))
        #expect(await server.reads == 5)
        #expect(await server.downloads == 1)
    }

    @Test(arguments: [ArtifactHTTP.Change.missing, .moved, .renamed, .replaced, .unsigned, .unknownScope])
    fileprivate func requiresFreshMatch(_ change: ArtifactHTTP.Change) async throws {
        let (bridge, server, item) = try await paired()
        await server.update(change)
        await #expect(throws: DesktopActionError.rejected) {
            try await bridge.download(item, chatID: "chat", messageID: "message")
        }
        #expect(await server.downloads == 0)
    }

    @Test(arguments: [ArtifactHTTP.Change.wrongOrigin, .invalidHandle])
    fileprivate func rejectsMalformedRoute(_ change: ArtifactHTTP.Change) async throws {
        let (bridge, server, item) = try await paired(initial: change)
        await #expect(throws: ConnectionError.invalidInput) {
            try await bridge.download(item, chatID: "chat", messageID: "message")
        }
        #expect(await server.downloads == 0)
    }

    @Test func deniesLANAndDisconnectedClients() async throws {
        let (bridge, server, item) = try await paired(lan: true)
        #expect(!bridge.allowsFileDownloads)
        await #expect(throws: DesktopActionError.rejected) {
            try await bridge.download(item, chatID: "chat", messageID: "message")
        }
        try await bridge.disconnect()
        await #expect(throws: ConnectionError.disconnected) {
            try await bridge.download(item, chatID: "chat", messageID: "message")
        }
        #expect(await server.reads == 3)
        #expect(await server.downloads == 0)
    }

    @Test func expiryClosesPairing() async throws {
        let (bridge, server, item) = try await paired()
        await server.update(.revoked)
        await #expect(throws: ConnectionError.expired) {
            try await bridge.download(item, chatID: "chat", messageID: "message")
        }
        #expect(await !bridge.capabilities.supports(.readChat))
        #expect(await server.downloads == 0)
    }

    @Test(arguments: [false, true])
    func overlappingPoll(disconnect: Bool) async throws {
        let (bridge, server, item) = try await paired()
        await server.update(.none, delay: .milliseconds(150))
        let download = Task { try await bridge.download(item, chatID: "chat", messageID: "message") }
        for _ in 0..<100 where await server.downloads == 0 { try await Task.sleep(for: .milliseconds(5)) }
        try #require(await server.downloads == 1)
        let poll = Task { try await bridge.desktopState(chatID: "chat", agentID: nil) }
        if disconnect {
            try await bridge.disconnect()
            await #expect(throws: CancellationError.self) { try await download.value }
            await #expect(throws: ConnectionError.disconnected) { try await poll.value }
        } else {
            #expect(try await download.value == Data([0, 42, 255]))
            #expect(try await poll.value.detail.summary.id == "chat")
        }
    }

    @Test func displayAndExportNames() {
        for name in ["", "..", "../local", "C:\\file", "name:part", "file\n", "\u{202e}txt.zip",
                     "/remote/api/chats/chat/artifacts/hidden", String(repeating: "a", count: 256)] {
            let item = ChatArtifact(id: "ref", name: name, kind: "file", canDownload: true)
            #expect(item.displayFilename == nil)
            #expect(item.exportFilename == nil)
        }
        for kind in ["folder", "unknown"] {
            let item = ChatArtifact(id: "ref", name: "Folder", kind: kind, canDownload: true)
            #expect(item.displayFilename == "Folder")
            #expect(item.exportFilename == nil)
        }
        #expect(ChatArtifact(id: "ref", name: "Photo.jpg", kind: "image", canDownload: false).exportFilename == nil)
        #expect(ChatArtifact(id: "ref", name: "Café.mp4", kind: "video", canDownload: true).exportFilename == "Café.mp4")
    }
}
