import Foundation

/// A definite refusal permits a new intent. Never replay an uncertain operation.
public enum DesktopActionError: Error, Equatable { case rejected, outcomeUnknown }
public enum AccessMode: String, CaseIterable, Sendable { case ask, auto, full }
public enum QueueChange: Sendable, Equatable { case steer, edit(String), remove }

public protocol ArtifactService: Sendable {
    func download(_ artifact: ChatArtifact, chatID: String, messageID: String) async throws -> Data
}

public protocol DesktopManagement: Sendable {
    var capabilities: Capabilities { get async }
    func workspace() async throws -> WorkspaceState
    func desktopState(chatID: String, agentID: String?) async throws -> DesktopState
    func catalog(chatID: String?) async throws -> ModelCatalog
    func create(_ text: String, projectID: String?, selection: ModelSelection?, operationID: UUID) async throws -> ChatSummary
    func open(chatID: String, operationID: UUID) async throws
    func rename(chatID: String, title: String, operationID: UUID) async throws
    func changeModel(chatID: String, selection: ModelSelection, operationID: UUID) async throws
    func changeAccess(chatID: String, runID: String, mode: AccessMode, operationID: UUID) async throws
    func changeQueue(chatID: String, item: QueueItem, action: QueueChange) async throws
    func sendToAgent(_ text: String, chatID: String, agentID: String, operationID: UUID) async throws
    func steer(_ text: String, chatID: String, operationID: UUID) async throws
    func answer(_ text: String, chatID: String, question: ChatQuestion, operationID: UUID) async throws
}

public struct ChatQuestion: Sendable, Equatable {
    public let artifacts: [ChatArtifact]
    public let runId: String
    public let questionId: String?
    public let prompt: String
    public let options: [String]
    public let recommended: Int?
    public let answerPending: Bool

    public init(runId: String,
                questionId: String?,
                prompt: String,
                options: [String],
                recommended: Int?,
                answerPending: Bool, artifacts: [ChatArtifact] = []) {
        self.artifacts = artifacts
        self.runId = runId
        self.questionId = questionId
        self.prompt = prompt
        self.options = options
        self.recommended = recommended
        self.answerPending = answerPending
    }
}

public struct WorkspaceState: Sendable, Equatable {
    public let chats: [ChatSummary]
    public let projects: [DesktopProject]
    public let isWorkspace: Bool
    public let canWrite: Bool

    public init(chats: [ChatSummary],
                projects: [DesktopProject],
                isWorkspace: Bool,
                canWrite: Bool) {
        self.chats = chats
        self.projects = projects
        self.isWorkspace = isWorkspace
        self.canWrite = canWrite
    }
}

public struct DesktopState: Sendable, Equatable {
    public let approvals: [Approval]
    public let detail: ChatDetail
    public let worker: WorkerDetail?
    public let queue: [QueueItem]
    public let queuePaused: Bool
    public let accessMode: AccessMode?
    public let accessRunID: String?
    public let model: String?
    public let canChangeModel: Bool
    public let canOpen: Bool
    public let canWrite: Bool

    public init(detail: ChatDetail,
                worker: WorkerDetail?,
                queue: [QueueItem],
                queuePaused: Bool,
                accessMode: AccessMode?,
                accessRunID: String?,
                model: String?,
                canChangeModel: Bool,
                canOpen: Bool,
                canWrite: Bool,
                approvals: [Approval] = []) {
        self.approvals = approvals
        self.detail = detail
        self.worker = worker
        self.queue = queue
        self.queuePaused = queuePaused
        self.accessMode = accessMode
        self.accessRunID = accessRunID
        self.model = model
        self.canChangeModel = canChangeModel
        self.canOpen = canOpen
        self.canWrite = canWrite
    }
}

public struct WorkerDetail: Sendable, Equatable, Identifiable {
    public let blocks: [ReplyBlock]
    public let id: String
    public let model, activity, update: String?
    public let assignment: String
    public let text: String
    public let messages: [ChatMessage]
    public let canSend: Bool

    public init(id: String,
                assignment: String,
                text: String,
                messages: [ChatMessage],
                canSend: Bool,
                model: String? = nil, activity: String? = nil, update: String? = nil, blocks: [ReplyBlock] = []) {
        self.blocks = blocks
        self.model = model
        self.activity = activity
        self.update = update
        self.id = id
        self.assignment = assignment
        self.text = text
        self.messages = messages
        self.canSend = canSend
    }
}

public struct QueueItem: Sendable, Equatable, Identifiable {
    public let id: String
    public let text: String
    public let steering: Bool
    public let version: Int
    public let fileNames: [String]

    public init(id: String,
                text: String,
                steering: Bool,
                version: Int, fileNames: [String] = []) {
        self.fileNames = fileNames
        self.id = id
        self.text = text
        self.steering = steering
        self.version = version
    }
}

public struct ModelSelection: Sendable, Equatable {
    public let provider: String
    public let model: String
    public let reasoningMode: String?
    public let serviceTier: String?

    public init(provider: String,
                model: String,
                reasoningMode: String?,
                serviceTier: String? = nil) {
        self.provider = provider
        self.model = model
        self.reasoningMode = reasoningMode
        self.serviceTier = serviceTier
    }
}

public struct ModelCatalog: Sendable, Equatable {
    public let providers: [ModelProvider]
    public let selection: ModelSelection?

    public init(providers: [ModelProvider],
                selection: ModelSelection?) {
        self.providers = providers
        self.selection = selection
    }
}

public struct ModelProvider: Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String
    public let models: [ModelOption]

    public init(id: String,
                label: String,
                models: [ModelOption]) {
        self.id = id
        self.label = label
        self.models = models
    }
}

public struct ModelOption: Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String
    public let modes: [ReasoningMode]
    public let defaultMode: String?
    public let serviceTiers: [ReasoningMode]
    public let defaultServiceTier: String?

    public init(id: String,
                label: String,
                modes: [ReasoningMode],
                defaultMode: String?,
                serviceTiers: [ReasoningMode] = [],
                defaultServiceTier: String? = nil) {
        self.id = id
        self.label = label
        self.modes = modes
        self.defaultMode = defaultMode
        self.serviceTiers = serviceTiers
        self.defaultServiceTier = defaultServiceTier
    }
}

public struct ReasoningMode: Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String

    public init(id: String,
                label: String) {
        self.id = id
        self.label = label
    }
}
