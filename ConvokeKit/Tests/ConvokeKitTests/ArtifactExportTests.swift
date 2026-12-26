import Foundation
import Testing
import ConvokeDomain
import ConvokeNetworking
@testable import ConvokeRemote

private actor ArtifactHTTP: HTTPTransport {
    enum Change {
        case none, missing, moved, renamed, replaced, unsigned, wrongOrigin, invalidHandle, revoked, unknownScope
        case image, expiredImage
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
        if url.path == path || url.path == path.replacingOccurrences(of: "/0-0-", with: "/q-0-") {
            downloads += 1
            guard !authenticated, !lan, limit == 32 * 1024 * 1024 else { throw ConnectionError.invalidInput }
            try await Task.sleep(for: delay)
            if change == .expiredImage { return HTTPReply(status: 404) }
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
        guard url.path == base + "/chat" else { throw ConnectionError.invalidInput }
        var item = ["id": change == .invalidHandle ? "invalid" : handle, "kind": "file",
                    "name": change == .renamed ? "changed.txt" : "Report.pdf"]
        if change != .unsigned {
            item["url"] = change == .wrongOrigin ? "https://invalid.example/file" : path
        }
        if change == .image || change == .expiredImage {
            item["kind"] = "image"
            item["name"] = "Map.png"
            var questionFile = item
            questionFile["id"] = "q" + String(handle.dropFirst())
            questionFile["url"] = path.replacingOccurrences(of: "/0-0-", with: "/q-0-")
            chat["question"] = ["runId": "run", "prompt": "Use this?", "artifacts": [questionFile]] as [String: Any]
        }
        chat["historyVersion"] = String(repeating: "h", count: 43)
        let message: [String: Any] = ["id": change == .moved ? "other" : "message",
                                      "role": "assistant", "text": "", "createdAt": "", "artifacts": [item]]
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
    @Test func loadsSignedImagesOnlyInTheirOriginalLocation() async throws {
        let (bridge, server, item) = try await paired(initial: .image)
        let state = try await bridge.desktopState(chatID: "chat", agentID: nil)
        let questionImage = try #require(state.detail.question?.artifacts.first)
        let data = try await bridge.preview(item, chatID: "chat", messageID: "message")
        #expect(data == Data([0, 42, 255]))
        let questionData = try await bridge.preview(questionImage, chatID: "chat", messageID: nil)
        #expect(questionData == data)
        await #expect(throws: ConnectionError.stale) {
            try await bridge.preview(questionImage, chatID: "chat", messageID: "message")
        }
        await #expect(throws: ConnectionError.stale) {
            try await bridge.preview(item, chatID: "other", messageID: "message")
        }
        #expect(await server.downloads == 2)
    }

    @Test func unavailablePreviewDoesNotInvalidateSession() async throws {
        let (bridge, _, item) = try await paired(initial: .expiredImage)
        await #expect(throws: ConnectionError.invalidResponse) {
            try await bridge.preview(item, chatID: "chat", messageID: "message")
        }
        let state = try await bridge.desktopState(chatID: "chat", agentID: nil)
        #expect(state.detail.summary.id == "chat")
    }

    @Test func replacingTranscriptDiscardsLatePreviewWithoutBlockingRefresh() async throws {
        let (bridge, server, item) = try await paired(initial: .image)
        await server.update(.image, delay: .milliseconds(300))
        let preview = Task { try await bridge.preview(item, chatID: "chat", messageID: "message") }
        for _ in 0..<100 where await server.downloads == 0 { try await Task.sleep(for: .milliseconds(5)) }
        try #require(await server.downloads == 1)
        await server.update(.missing)
        let state = try await bridge.desktopState(chatID: "chat", agentID: nil)
        #expect(state.detail.messages.isEmpty)
        await #expect(throws: ConnectionError.stale) { try await preview.value }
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
