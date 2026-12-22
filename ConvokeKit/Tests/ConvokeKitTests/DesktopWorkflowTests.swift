#if os(macOS)
import Foundation
import Testing
import Vision
import ConvokeDomain
import ConvokeNetworking
@testable import ConvokeRemote

// Substitute only the relay. Desktop still checks Host, bearer, body and run headers.
private actor LoopbackRelay: HTTPTransport {
    private var port: Int
    private let transport = DesktopTransport()
    private var loseReply = false
    private(set) var writes = 0

    init(port: Int) { self.port = port }
    func routeToReplacement(port: Int) { self.port = port }
    func loseNextWriteReply() { loseReply = true }

    func send(_ request: URLRequest, limit: Int) async throws -> HTTPReply {
        guard let url = request.url, url.scheme == "https", url.host == "workflow.trycloudflare.com",
              url.query == nil, url.fragment == nil,
              let local = URL(string: "http://127.0.0.1:\(port)") else { throw ConnectionError.invalidResponse }
        var forwarded = request
        forwarded.url = local.appending(path: url.path)
        forwarded.setValue(url.host, forHTTPHeaderField: "Host")
        let write = request.httpMethod == "POST"
        if write { writes += 1 }
        let reply = try await transport.send(forwarded, limit: limit)
        if write && loseReply {
            loseReply = false
            throw URLError(.networkConnectionLost)
        }
        return reply
    }
}

private func withDesktopProcess(_ arguments: [String] = [],
                                test: (FileHandle, FileHandle) async throws -> Void) async throws {
    let environment = ProcessInfo.processInfo.environment
    let process = Process()
    let input = Pipe()
    let output = Pipe()
    process.standardInput = input
    process.standardOutput = output
    process.standardError = FileHandle.nullDevice
    process.executableURL = URL(fileURLWithPath: try #require(environment["CONVOKE_NODE"]))
    process.environment = environment.filter { ["CONVOKE_DESKTOP_SERVER", "NODE_PATH"].contains($0.key) }
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    process.arguments = [root.appending(path: "../../../Scripts/desktop-workflow.cjs").standardizedFileURL.path] + arguments
    try process.run()
    defer {
        try? input.fileHandleForWriting.close()
        if process.isRunning { process.terminate() }
        process.waitUntilExit()
    }

    try await test(input.fileHandleForWriting, output.fileHandleForReading)
}

private func readInvite(_ output: FileHandle, qr: Bool) async throws -> (DesktopInvite, Int) {
    var data = Data()
    for try await byte in output.bytes {
        if byte == 10 { break }
        guard data.count < (qr ? 32768 : 512) else { throw ConnectionError.invalidInvitation }
        data.append(byte)
    }
    struct Session: Decodable { let port: Int, url: String?, qr: Data? }
    guard let session = try? JSONDecoder().decode(Session.self, from: data),
          (1...65535).contains(session.port) else { throw ConnectionError.invalidInvitation }
    if qr {
        guard let image = session.qr, session.url == nil else { throw ConnectionError.invalidInvitation }
        let scan = VNDetectBarcodesRequest()
        scan.symbologies = [.qr]
        do {
            try VNImageRequestHandler(data: image, options: [:]).perform([scan])
        } catch {
            throw ConnectionError.invalidInvitation
        }
        guard scan.results?.count == 1, let link = scan.results?.first?.payloadStringValue else {
            throw ConnectionError.invalidInvitation
        }
        return (try DesktopInvite(link), session.port)
    }
    guard let link = session.url else { throw ConnectionError.invalidInvitation }
    return (try DesktopInvite(link), session.port)
}

private func withDesktop(_ test: (DesktopBridge, LoopbackRelay) async throws -> Void) async throws {
    try await withDesktopProcess { _, output in
        let (invite, port) = try await readInvite(output, qr: false)
        let relay = LoopbackRelay(port: port)
        let bridge = try await DesktopBridge.connect(invite, trustedLAN: false, transport: relay, writes: true)
        try await test(bridge, relay)
        try await bridge.disconnect()
    }
}

@Suite(.enabled(if: ProcessInfo.processInfo.environment["CONVOKE_DESKTOP_SERVER"] != nil))
struct DesktopWorkflowTests {
    @Test(.enabled(if: ProcessInfo.processInfo.environment["CONVOKE_DESKTOP_PATCHES"] == "1"))
    func recordedPatchRoundTrip() async throws {
        try await withDesktopProcess(["--recorded-patch"]) { _, output in
            let (invite, port) = try await readInvite(output, qr: false)
            let relay = LoopbackRelay(port: port)
            let bridge = try await DesktopBridge.connect(invite, trustedLAN: false, transport: relay, writes: false)
            let detail = try await bridge.chat(id: "fixture")
            let turn = try #require(detail.messages.first?.turn)
            #expect(turn.changes.first?.path == "example.swift")
            let files = try await bridge.changes(chatID: "fixture", runID: turn.id)
            #expect(files.first?.name == "example.swift")
            #expect(files.first?.patch == "@@ -2 +2 @@\n-old\n+new")
            #expect(await relay.writes == 0)
            try await bridge.disconnect()
        }
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["CONVOKE_DESKTOP_QR"] == "1"))
    func workspaceQRRevocation() async throws {
        try await withDesktopProcess(["--workspace-qr"]) { input, output in
            let (invite, port) = try await readInvite(output, qr: true)
            let relay = LoopbackRelay(port: port)
            let bridge = try await DesktopBridge.connect(invite, trustedLAN: false, transport: relay, writes: true)
            let workspace = try await bridge.workspace()
            try #require(workspace.isWorkspace && workspace.canWrite && workspace.chats.map(\.id) == ["fixture"])
            try await bridge.send("Synthetic ping", chatID: "fixture", operationID: UUID())
            #expect(try await bridge.chat(id: "fixture").messages.map(\.text) == ["Synthetic ping"])

            // Reuse the simulated HTTPS origin so the replacement listener must reject the old bearer.
            try input.write(contentsOf: Data([1]))
            let (replacement, nextPort) = try await readInvite(output, qr: true)
            await relay.routeToReplacement(port: nextPort)
            await #expect(throws: ConnectionError.expired) { try await bridge.listChats() }
            #expect(await !bridge.capabilities.supports(.sendMessage))
            await #expect(throws: ConnectionError.disconnected) {
                try await bridge.send("Stale", chatID: "fixture", operationID: UUID())
            }

            let fresh = try await DesktopBridge.connect(replacement, trustedLAN: false, transport: relay, writes: false)
            #expect(try await fresh.chat(id: "fixture").messages.map(\.text) == ["Synthetic ping"])
            await #expect(throws: ConvokeError.unsupported(.sendMessage)) {
                try await fresh.send("Blocked", chatID: "fixture", operationID: UUID())
            }
            #expect(await relay.writes == 1)
            try await fresh.disconnect()
        }
    }

    @Test func targetedWorkerAndQueueRevision() async throws {
        try await withDesktop { bridge, relay in
            let initial = try await bridge.desktopState(chatID: "fixture", agentID: "worker")
            let item = try #require(initial.queue.first)
            #expect(initial.worker?.canSend == true)
            try await bridge.sendToAgent("Worker note", chatID: "fixture", agentID: "worker", operationID: UUID())
            let updated = try await bridge.desktopState(chatID: "fixture", agentID: "worker")
            #expect(updated.worker?.messages.last?.text == "Worker note")
            try await bridge.changeQueue(chatID: "fixture", item: item, action: .edit("Revised"))
            await #expect(throws: DesktopActionError.rejected) {
                try await bridge.changeQueue(chatID: "fixture", item: item, action: .remove)
            }
            #expect(try await bridge.desktopState(chatID: "fixture", agentID: nil).queue.first?.text == "Revised")
            #expect(await relay.writes == 2)
        }
    }

    @Test func scopedQuestionAndStaleTargets() async throws {
        try await withDesktop { bridge, relay in
            let index = try await bridge.workspace()
            #expect(!index.isWorkspace && index.canWrite)
            await #expect(throws: DesktopActionError.rejected) {
                try await bridge.open(chatID: "fixture", operationID: UUID())
            }
            try await bridge.send("Ask", chatID: "fixture", operationID: UUID())
            let snapshot = try await bridge.desktopState(chatID: "fixture", agentID: nil)
            let question = try #require(snapshot.detail.question)
            #expect(!snapshot.detail.canSend && !snapshot.canOpen)
            let stale = ChatQuestion(runId: question.runId, questionId: question.questionId,
                                     prompt: "Changed", options: [], recommended: nil, answerPending: false)
            await #expect(throws: DesktopActionError.rejected) {
                try await bridge.answer("Reply", chatID: "fixture", question: stale, operationID: UUID())
            }
            #expect(await relay.writes == 1)
            try await bridge.answer("Reply", chatID: "fixture", question: question, operationID: UUID())
            #expect(try await bridge.desktopState(chatID: "fixture", agentID: nil).detail.question == nil)
            #expect(await relay.writes == 2)
        }
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["CONVOKE_DESKTOP_ATTACHMENTS"] == "1"))
    func attachmentIsBoundToOneIntent() async throws {
        try await withDesktop { bridge, relay in
            let operation = UUID()
            let data = Data("fixture".utf8)
            try await bridge.sendAttachment("A note", name: "note.txt", data: data,
                                            chatID: "fixture", operationID: operation)
            let detail = try await bridge.chat(id: "fixture")
            #expect(detail.messages.last?.fileNames == ["note.txt"])
            #expect(detail.messages.last?.text == "A note")
            await #expect(throws: ConvokeError.duplicate) {
                try await bridge.sendAttachment("A note", name: "note.txt", data: data,
                                                chatID: "fixture", operationID: operation)
            }
            #expect(await relay.writes == 1)
        }
    }

    @Test func attachmentCannotBypassQuestion() async throws {
        try await withDesktop { bridge, relay in
            try await bridge.send("Ask", chatID: "fixture")
            await #expect(throws: DesktopActionError.rejected) {
                try await bridge.sendAttachment("Reply", name: "note.txt", data: Data("fixture".utf8),
                                                chatID: "fixture", operationID: UUID())
            }
            #expect(await relay.writes == 1)
        }
    }

    @Test func sendOnce() async throws {
        try await withDesktop { bridge, relay in
            let chats = try await bridge.listChats()
            let id = try #require(chats.first?.id)
            let idle = try await bridge.chat(id: id)
            #expect(idle.canSend && !idle.canStop && idle.messages.isEmpty)
            let operation = UUID()
            try await bridge.send("  Hello  ", chatID: id, operationID: operation)
            await #expect(throws: ConvokeError.duplicate) {
                try await bridge.send("Hello", chatID: id, operationID: operation)
            }
            let running = try await bridge.chat(id: id)
            #expect(running.messages.map(\.text) == ["Hello"])
            #expect(running.summary.status == "running")
            #expect(await relay.writes == 1)
        }
    }

    @Test func conflictRequiresExplicitRetry() async throws {
        try await withDesktop { bridge, relay in
            let operation = UUID()
            await #expect(throws: ConvokeError.unsupported(.sendMessage)) {
                try await bridge.send("Conflict", chatID: "fixture", operationID: operation)
            }
            #expect(await relay.writes == 1)
            #expect(try await bridge.chat(id: "fixture").messages.isEmpty)
            try await bridge.send("Conflict", chatID: "fixture", operationID: operation)
            #expect(try await bridge.chat(id: "fixture").messages.count == 1)
            #expect(await relay.writes == 2)
        }
    }

    @Test func lostReceiptDoesNotReplay() async throws {
        try await withDesktop { bridge, relay in
            let operation = UUID()
            await relay.loseNextWriteReply()
            await #expect(throws: ConnectionError.outcomeUnknown) {
                try await bridge.send("Fixture", chatID: "fixture", operationID: operation)
            }
            await #expect(throws: ConvokeError.duplicate) {
                try await bridge.send("Fixture", chatID: "fixture", operationID: operation)
            }
            let refreshed = try await bridge.chat(id: "fixture")
            #expect(refreshed.messages.map(\.text) == ["Fixture"])
            #expect(await relay.writes == 1)
        }
    }

    @Test func clippedApprovalStaysOnDesktop() async throws {
        try await withDesktop { bridge, relay in
            try await bridge.send("Long request", chatID: "fixture")
            #expect(try await bridge.pending(chatID: "fixture").isEmpty)
            #expect(await relay.writes == 1)
        }
    }

    @Test func decisionsRequireUnchangedApproval() async throws {
        try await withDesktop { bridge, relay in
            try await bridge.send("Fixture", chatID: "fixture")
            let shown = try await bridge.pending(chatID: "fixture")
            try #require(shown.count == 2)
            try await bridge.decide(.allow, approval: shown[0], chatID: "fixture")
            await #expect(throws: ConvokeError.staleApproval) {
                try await bridge.decide(.deny, approval: shown[1], chatID: "fixture")
            }
            #expect(await relay.writes == 2)
            let pending = try await bridge.pending(chatID: "fixture")
            let revised = try #require(pending.first)
            #expect(revised.id == shown[1].id && revised.details != shown[1].details)
            try await bridge.decide(.deny, approval: revised, chatID: "fixture")
            #expect(try await bridge.pending(chatID: "fixture").isEmpty)
            #expect(await relay.writes == 3)
        }
    }

    @Test func stopRequiresCurrentRun() async throws {
        try await withDesktop { bridge, relay in
            try await bridge.send("Fixture", chatID: "fixture")
            let running = try await bridge.chat(id: "fixture")
            let run = try #require(running.stopRunId)
            try await bridge.stop(chatID: "fixture", runID: run)
            let stopped = try await bridge.chat(id: "fixture")
            #expect(stopped.summary.status == "cancelled" && !stopped.canStop)
            #expect(try await bridge.pending(chatID: "fixture").isEmpty)

            try await bridge.send("New run", chatID: "fixture")
            await #expect(throws: ConvokeError.staleRun) {
                try await bridge.stop(chatID: "fixture", runID: run)
            }
            let current = try await bridge.chat(id: "fixture")
            #expect(current.canStop && current.stopRunId != run)
            #expect(await relay.writes == 3)
        }
    }
}
#endif
