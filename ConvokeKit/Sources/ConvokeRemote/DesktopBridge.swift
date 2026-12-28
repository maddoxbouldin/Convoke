import Foundation
import ConvokeDomain
import ConvokeNetworking

public typealias DesktopConnectionError = ConvokeNetworking.ConnectionError
public typealias DesktopScreenError = ConvokeNetworking.RemoteScreenError
public typealias DesktopMonitor = ConvokeNetworking.RemoteDisplay

/// One short-lived bridge per confirmed invitation. No keychain or disk cache.
private struct SessionOnly: CredentialStore {
    func read() -> Data? { nil }
    func save(_ data: Data) {}
    func clear() {}
}

public struct DesktopInvite: Sendable, CustomStringConvertible, CustomReflectable {
    fileprivate let value: Invitation
    public var origin: URL { value.origin }
    public var isLAN: Bool { value.mode == .lan }
    public var description: String { "DesktopInvite(redacted)" }
    public var customMirror: Mirror { Mirror(self, children: [:]) }
    let link: String
    var chatID: String? { value.chatID }
    public var isPrivateNetwork: Bool { origin.host?.hasSuffix(".ts.net") == true }
    /// HTTPS links (Tailscale or Internet) can be kept. Local HTTP links never are.
    public var canBeSaved: Bool { !isLAN }
    public init(_ input: String) throws { value = try Invitation(input); link = input }
    static let vault = KeychainStore(service: "Convoke.Tailnet.v1")
    public func remember() throws {
        guard isPrivateNetwork else { throw DesktopConnectionError.invalidInvitation }
        try Self.vault.save(Data(link.utf8))
    }
    public static func remembered() throws -> DesktopInvite? {
        guard let bytes = try vault.read() else { return nil }
        let invite = try DesktopInvite(String(decoding: bytes, as: UTF8.self))
        return invite.isPrivateNetwork ? invite : nil
    }
    public static func forget() throws { try vault.clear() }
}

public actor DesktopBridge: ConvokeClient, ApprovalService {
    private let client: DesktopClient
    /// Authorized directory returned by pairing. Use only to choose the initial screen.
    public nonisolated let initialWorkspace: WorkspaceState
    /// Reuse authenticated directory reads for the inbox and Lock Screen.
    /// This never starts another request while the user is composing or sending.
    public private(set) var recentDirectory: (chats: [ChatSummary], date: Date)?
    public nonisolated let isLAN: Bool
    public nonisolated let origin: URL
    private let writes: Bool
    private let pairingID = UUID()
    private var history: (id: UUID, snapshot: DesktopV1.Snapshot)?
    private var closed = false {
        didSet { if closed { history = nil; recentDirectory = nil } }
    }
    public nonisolated let allowsFileDownloads: Bool
    public nonisolated let allowsWorkbench: Bool
    public nonisolated let allowsLiveUpdates: Bool
    private var registeredActivity = false
    private enum Operation { case other, polling, download }
    private var active: Operation?
    private var waitingRead: CheckedContinuation<Void, Never>?

    @discardableResult
    public static func probe(_ invite: DesktopInvite) async throws -> [ChatSummary] {
        try await probe(invite, transport: DesktopTransport())
    }

    @discardableResult
    static func probe(_ invite: DesktopInvite, transport: any HTTPTransport,
                      timeout: Duration = .seconds(4)) async throws -> [ChatSummary] {
        guard invite.canBeSaved else { throw ConnectionError.invalidInvitation }
        return try await withThrowingTaskGroup(of: [ChatSummary].self) { tasks in
            tasks.addTask {
                let client = DesktopClient(transport: transport, credentials: SessionOnly(), cacheURL: nil)
                let directory = try await client.pair(invite.value)
                if directory.scope != "workspace", let id = invite.chatID,
                   !directory.chats.contains(where: { $0.id == id }) {
                    throw ConnectionError.stale
                }
                return try DesktopV1(index: JSONEncoder().encode(directory)).chats
            }
            tasks.addTask {
                try await Task.sleep(for: timeout)
                throw ConnectionError.timeout
            }
            defer { tasks.cancelAll() }
            return try await tasks.next() ?? []
        }
    }

    /// Consent applies only to this pairing. Even trusted HTTP invitations remain read-only.
    public static func connect(_ invite: DesktopInvite, trustedLAN: Bool = false,
                               enableActions: Bool = false) async throws -> DesktopBridge {
        try await connect(invite, trustedLAN: trustedLAN, transport: DesktopTransport(), writes: enableActions)
    }

    static func connect(_ invite: DesktopInvite, trustedLAN: Bool, transport: any HTTPTransport,
                        writes: Bool) async throws -> DesktopBridge {
        let client = DesktopClient(transport: transport, credentials: SessionOnly(), cacheURL: nil)
        let index = try await client.pair(invite.value, trustedLAN: trustedLAN)
        let profile = try DesktopV1(index: JSONEncoder().encode(index))
        return DesktopBridge(client, invite: invite, writes: writes, profile: profile,
                             workbench: index.workbench == true, liveUpdates: index.liveUpdates == true)
    }

    private init(_ client: DesktopClient, invite: DesktopInvite, writes: Bool, profile: DesktopV1,
                 workbench: Bool, liveUpdates: Bool) {
        self.isLAN = invite.isLAN
        self.origin = invite.origin
        self.client = client
        let secure = invite.origin.scheme == "https" && profile.recognized
        self.writes = writes && secure
        self.allowsWorkbench = writes && secure && profile.workspace && workbench
        self.allowsLiveUpdates = writes && secure && profile.workspace && liveUpdates
        self.allowsFileDownloads = secure
        self.recentDirectory = (profile.chats, .now)
        self.initialWorkspace = WorkspaceState(chats: profile.chats, projects: profile.projects,
                                               isWorkspace: profile.workspace, canWrite: writes && secure)
    }

    public func workbench<Response: Decodable & Sendable, Input: Encodable & Sendable>(
        _ feature: String, action: String, chatID: String, input: Input
    ) async throws -> Response {
        guard !closed, allowsWorkbench else { throw ConnectionError.forbidden }
        let data = try await workspaceRequest {
            try await client.workbench(feature, action: action, chatID: chatID, input: input)
        }
        guard !closed else { throw CancellationError() }
        return try JSONDecoder().decode(Response.self, from: data)
    }

    public func registerActivity(_ token: Data?, background: Bool) async throws {
        guard !closed, allowsLiveUpdates else { throw ConnectionError.forbidden }
        if token != nil { registeredActivity = true }
        try await workspaceRequest { try await client.registerActivity(token, background: background) }
    }

    private func workspaceRequest<T: Sendable>(_ request: () async throws -> T) async throws -> T {
        do { return try await request() }
        catch let error as ConnectionError where error == .expired || error == .disconnected {
            closed = true
            throw error
        }
    }

    public func monitorLAN() async {
        guard isLAN, !closed else { return }
        await client.observeNetwork()
    }

    public func disconnect() async throws {
        closed = true
        if registeredActivity {
            registeredActivity = false
            try? await client.registerActivity(nil, background: false)
        }
        try await client.disconnect()
    }

    public func screens() async throws -> [DesktopMonitor] {
        guard !closed else { throw ConnectionError.disconnected }
        do { return try await client.screenCatalog().displays }
        catch ConnectionError.expired {
            closed = true
            throw ConnectionError.expired
        }
    }

    public func watchScreen(_ id: String, receive: @Sendable @escaping (Data) async throws -> Void) async throws {
        guard !closed else { throw ConnectionError.disconnected }
        do { try await client.watchScreen(id, receive: receive) }
        catch ConnectionError.expired {
            closed = true
            throw ConnectionError.expired
        }
    }

    public var capabilities: Capabilities {
        let features = ["listChats", "readChat"] + (writes ? ["sendMessage", "stopRun", "resolveApproval", "steer", "answerQuestion", "changeModel"] : [])
        return Capabilities(version: 1, advertised: closed ? [] : features)
    }

    private func withSession<Value: Sendable>(kind: Operation = .other,
                                              _ operation: () async throws -> Value) async throws -> Value {
        try Task.checkCancellation()
        // A foreground poll and a single explicit file read can overlap. Never queue a write.
        if !closed, waitingRead == nil,
           (active == .polling && kind == .download || active == .download && kind == .polling) {
            await withCheckedContinuation { waitingRead = $0 }
            try Task.checkCancellation()
        }
        guard !closed else { throw ConnectionError.disconnected }
        guard active == nil else { throw ConnectionError.busy }
        active = kind
        defer {
            active = nil
            waitingRead?.resume()
            waitingRead = nil
        }
        do {
            let result = try await operation()
            guard !closed else { throw CancellationError() }
            return result
        } catch let error as ConnectionError where error == .expired || error == .disconnected || error == .forbidden || error == .untrustedNetwork || (isLAN && error == .offline) {
            try await disconnect()
            throw error
        } catch ConnectionError.duplicate {
            throw ConvokeError.duplicate
        }
    }

    public func listChats() async throws -> [ChatSummary] {
        try await withSession { try await directory().chats }
    }

    private struct Envelope: Encodable { let chat: Chat }

    private func read(_ id: String, agentID: String? = nil,
                      requireKnownScope: Bool = false) async throws -> (DesktopV1.Snapshot, Chat) {
        let snapshot = try await client.refresh(chatID: id, agentID: agentID)
        guard !closed else { throw CancellationError() }
        try Task.checkCancellation()
        guard let chat = snapshot.chat, let lead = snapshot.leadChat(reusing: history?.id) else {
            throw ConvokeError.chatNotFound
        }
        let decoder = try DesktopV1(index: JSONEncoder().encode(snapshot.directory), pairing: pairingID)
        guard !requireKnownScope || decoder.recognized else { throw DesktopActionError.rejected }
        let decoded = try decoder.decode(JSONEncoder().encode(Envelope(chat: lead)), requestedID: id,
                                         cached: history?.snapshot, writable: writes)
        history = (snapshot.historyID, decoded)
        recentDirectory = (decoder.chats, .now)
        return (decoded, chat)
    }

    public func chat(id: String) async throws -> ChatDetail {
        try await withSession {
            let detail = try await read(id).0.detail
            if writes { return detail }
            return ChatDetail(summary: detail.summary, messages: detail.messages, agents: detail.agents)
        }
    }

    public func send(_ text: String, chatID: String, operationID: UUID) async throws {
        try await withSession {
            guard writes else { throw ConvokeError.unsupported(.sendMessage) }
            guard await client.delivery(of: operationID) == .notSubmitted else { throw ConvokeError.duplicate }
            guard text.utf16.count <= 20_000 else { throw ConvokeError.tooLong }
            guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw ConvokeError.emptyMessage }
            do {
                guard try await read(chatID).0.capabilities.supports(.sendMessage) else {
                    throw ConvokeError.unsupported(.sendMessage)
                }
                try await client.send(text, chatID: chatID, operationID: operationID)
            } catch let error as ConnectionError {
                guard error != .expired, error != .forbidden, error != .duplicate,
                      !closed, await client.delivery(of: operationID) == .notSubmitted else { throw error }
                // Definite rejection keeps the draft editable. Never retry an uncertain send.
                throw ConvokeError.unsupported(.sendMessage)
            }
        }
    }

    public func stop(chatID: String, runID: String) async throws {
        try await withSession {
            guard writes else { throw ConvokeError.unsupported(.stopRun) }
            let snapshot = try await read(chatID).0
            guard snapshot.capabilities.supports(.stopRun), snapshot.detail.stopRunId == runID else {
                throw ConvokeError.staleRun
            }
            try await client.stop(chatID: chatID, runID: runID)
        }
    }

    public func pending(chatID: String) async throws -> [ConvokeDomain.Approval] {
        try await withSession {
            guard writes else { return [] }
            return try await read(chatID).0.approvals
        }
    }

    public func decide(_ decision: ConvokeDomain.Decision, approval: ConvokeDomain.Approval, chatID: String) async throws {
        try await withSession {
            guard writes else { throw ConvokeError.unsupported(.resolveApproval) }
            let (snapshot, chat) = try await read(chatID)
            guard snapshot.approvals.contains(approval),
                  let item = chat.permissions?.approvals.first(where: { $0.id == approval.id }) else {
                throw ConvokeError.staleApproval
            }
            try await client.decide(decision == .allow ? .allow : .deny, approval: item, chatID: chatID)
        }
    }
}

extension DesktopBridge: AttachmentService {
    public func sendAttachment(_ text: String, name: String, data: Data, chatID: String,
                               operationID: UUID) async throws {
        try await action {
            guard await client.delivery(of: operationID) == .notSubmitted else { throw ConvokeError.duplicate }
            let current = try await state(chatID)
            guard current.canWrite, current.detail.canSend, current.detail.question == nil else {
                throw DesktopActionError.rejected
            }
            try await client.sendAttachment(text, name: name, data: data, chatID: chatID, operationID: operationID)
        }
    }
}

extension DesktopBridge: ArtifactService {
    public func preview(_ item: ChatArtifact, chatID: String, messageID: String?) async throws -> Data {
        guard !closed, allowsFileDownloads, item.exportFilename != nil else { throw DesktopActionError.rejected }
        let bytes = try await client.imagePreview(reference: item.id, chatID: chatID, messageID: messageID)
        guard !closed else { throw CancellationError() }
        return bytes
    }

    public func download(_ artifact: ChatArtifact, chatID: String, messageID: String) async throws -> Data {
        try await withSession(kind: .download) {
            guard allowsFileDownloads, artifact.exportFilename != nil,
                  !messageID.isEmpty, messageID.utf16.count <= 160 else { throw DesktopActionError.rejected }
            let (_, chat) = try await read(chatID, requireKnownScope: true)
            guard let message = chat.messages?.first(where: { $0.id == messageID }),
                  let current = message.artifacts?.first(where: { $0.domain == artifact })
            else { throw DesktopActionError.rejected }
            // Only the transport sees the signed handle, validates its route and requests the bytes.
            return try await client.download(current, chatID: chatID)
        }
    }
}

public extension ChatArtifact {
    /// Never present a remote path or use a handle as a fallback filename.
    var displayFilename: String? {
        let forbidden = CharacterSet.controlCharacters.union(.newlines).union(CharacterSet(charactersIn: "/\\:"))
        guard !name.isEmpty, name.utf8.count <= 255, !name.hasPrefix("."),
              name == name.trimmingCharacters(in: .whitespacesAndNewlines),
              name.rangeOfCharacter(from: forbidden) == nil else { return nil }
        return name
    }

    var exportFilename: String? {
        guard canDownload, ["file", "image", "video"].contains(kind) else { return nil }
        return displayFilename
    }
}

extension DesktopBridge: DesktopManagement, NewChatAttachmentService {
    private func directory() async throws -> DesktopV1 {
        let index = try await client.refresh()
        try Task.checkCancellation()
        guard !closed else { throw ConnectionError.disconnected }
        let profile = try DesktopV1(index: JSONEncoder().encode(index.directory))
        recentDirectory = (profile.chats, .now)
        return profile
    }

    public func workspace() async throws -> WorkspaceState {
        try await withSession {
            let index = try await directory()
            return WorkspaceState(chats: index.chats, projects: index.projects,
                                  isWorkspace: index.workspace, canWrite: writes && index.recognized)
        }
    }

    private func state(_ id: String, agent: String? = nil) async throws -> DesktopState {
        let (snapshot, chat) = try await read(id, agentID: agent)
        return try snapshot.desktopState(chat: chat, agentID: agent)
    }

    public func desktopState(chatID: String, agentID: String?) async throws -> DesktopState {
        try await withSession(kind: .polling) { try await state(chatID, agent: agentID) }
    }

    private func action<T: Sendable>(_ operation: () async throws -> T) async throws -> T {
        guard writes else { throw DesktopActionError.rejected }
        do { return try await withSession(operation) }
        catch ConnectionError.outcomeUnknown { throw DesktopActionError.outcomeUnknown }
        catch ConnectionError.storage { throw DesktopActionError.outcomeUnknown }
        catch ConvokeError.duplicate { throw ConvokeError.duplicate }
        catch is CancellationError { throw CancellationError() }
        catch { throw DesktopActionError.rejected }
    }

    private func models(_ id: String?) async throws -> DesktopCatalog {
        if let id {
            guard try await state(id).canChangeModel else { throw DesktopActionError.rejected }
        } else {
            guard try await directory().workspace else { throw DesktopActionError.rejected }
        }
        return try await client.models(chatID: id)
    }

    public func catalog(chatID: String?) async throws -> ModelCatalog {
        try await action { try await models(chatID).domain }
    }

    public func create(_ text: String, projectID: String?, selection: ModelSelection?,
                       operationID: UUID) async throws -> ChatSummary {
        try await create(text, projectID: projectID, selection: selection, operationID: operationID,
                         attachment: nil)
    }

    public func createWithAttachment(_ text: String, name: String, data: Data, projectID: String?,
                                     selection: ModelSelection?, operationID: UUID) async throws -> ChatSummary {
        try await create(text, projectID: projectID, selection: selection, operationID: operationID,
                         attachment: (name, data))
    }

    private func create(_ text: String, projectID: String?, selection: ModelSelection?,
                        operationID: UUID, attachment: (name: String, data: Data)?) async throws -> ChatSummary {
        try await action {
            let index = try await directory()
            guard index.workspace, projectID.map({ id in index.projects.contains { $0.id == id } }) ?? true
            else { throw DesktopActionError.rejected }
            var choice: DesktopSelection?
            if let selection { choice = try await client.models(chatID: nil).validate(selection) }
            let row: Summary
            if let attachment {
                row = try await client.create(text, projectID: projectID, selection: choice,
                                              operationID: operationID, attachmentName: attachment.name,
                                              attachmentData: attachment.data)
            } else {
                row = try await client.create(text, projectID: projectID, selection: choice, operationID: operationID)
            }
            return ChatSummary(id: row.id, title: row.title, status: row.status, updatedAt: row.updatedAt)
        }
    }

    public func open(chatID: String, operationID: UUID) async throws {
        try await action {
            guard try await state(chatID).canOpen else { throw DesktopActionError.rejected }
            try await client.open(chatID: chatID, operationID: operationID)
        }
    }

    public func rename(chatID: String, title: String, operationID: UUID) async throws {
        try await action {
            guard try await state(chatID).canWrite else { throw DesktopActionError.rejected }
            try await client.rename(chatID: chatID, title: title, operationID: operationID)
        }
    }

    public func changeModel(chatID: String, selection: ModelSelection, operationID: UUID) async throws {
        try await action {
            let choice = try await models(chatID).validate(selection)
            try await client.changeModel(chatID: chatID, selection: choice, operationID: operationID)
        }
    }

    public func changeAccess(chatID: String, runID: String, mode: AccessMode, operationID: UUID) async throws {
        try await action {
            let current = try await state(chatID)
            guard current.accessRunID == runID, current.accessMode != mode else { throw DesktopActionError.rejected }
            try await client.changeAccess(chatID: chatID, runID: runID, accessMode: mode.rawValue, operationID: operationID)
        }
    }

    public func changeQueue(chatID: String, item: QueueItem, action change: QueueChange) async throws {
        try await action {
            let current = try await state(chatID)
            guard current.canWrite, current.queue.contains(item), !item.steering, item.fileNames.isEmpty
            else { throw DesktopActionError.rejected }
            let command: QueueAction
            switch change {
            case .steer:
                guard current.detail.canSteer, !current.queuePaused else { throw DesktopActionError.rejected }
                command = .steer
            case .edit(let text): command = .edit(text)
            case .remove: command = .remove
            }
            try await client.changeQueue(command, chatID: chatID, messageID: item.id, version: item.version)
        }
    }

    public func sendToAgent(_ text: String, chatID: String, agentID: String, operationID: UUID) async throws {
        try await action {
            guard try await state(chatID, agent: agentID).worker?.canSend == true
            else { throw DesktopActionError.rejected }
            try await client.send(text, chatID: chatID, operationID: operationID, agentID: agentID)
        }
    }

    public func steer(_ text: String, chatID: String, operationID: UUID) async throws {
        try await action {
            guard try await state(chatID).detail.canSteer else { throw DesktopActionError.rejected }
            try await client.send(text, chatID: chatID, operationID: operationID, steer: true)
        }
    }

    public func answer(_ text: String, chatID: String, question: ChatQuestion, operationID: UUID) async throws {
        try await action {
            let (snapshot, chat) = try await read(chatID)
            guard snapshot.capabilities.supports(.answerQuestion), snapshot.detail.question == question,
                  let target = chat.question else { throw DesktopActionError.rejected }
            try await client.send(text, chatID: chatID, operationID: operationID, answering: target)
        }
    }
}
