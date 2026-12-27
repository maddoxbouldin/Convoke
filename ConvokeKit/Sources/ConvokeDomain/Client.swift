import Foundation

/// Names internal to the adapter. The desktop currently has no feature manifest.
public enum Capability: String, CaseIterable, Sendable {
    case listChats, readChat, sendMessage, stopRun, steer, changeModel, resolveApproval, answerQuestion
}

public struct Capabilities: Sendable, Equatable {
    private let enabled: Set<Capability>
    public init(version: Int?, advertised: [String]?) {
        enabled = version == 1 ? Set((advertised ?? []).compactMap(Capability.init(rawValue:))) : []
    }
    public func supports(_ feature: Capability) -> Bool { enabled.contains(feature) }
}

public enum ConvokeError: Error, Equatable {
    case unsupported(Capability), chatNotFound, emptyMessage, tooLong, staleRun, incompatible, duplicate, staleApproval
}

public struct ChatSummary: Identifiable, Sendable, Equatable, Decodable {
    public let id, title, status, updatedAt: String
    /// Includes worker activity. Never use this presentation hint to authorize an action.
    public let sidebarStatus: String?
    // Only an adapter with verified membership can supply a project.
    private enum CodingKeys: String, CodingKey { case id, title, status, updatedAt, sidebarStatus }
    public private(set) var project: DesktopProject?

    public init(id: String, title: String, status: String, updatedAt: String,
                project: DesktopProject? = nil, sidebarStatus: String? = nil) {
        self.project = project
        self.sidebarStatus = sidebarStatus
        self.id = id
        self.title = title
        self.status = status
        self.updatedAt = updatedAt
    }
}

public struct ChatArtifact: Identifiable, Sendable, Equatable {
    public let id, name, kind: String
    public let canDownload: Bool
    public init(id: String, name: String, kind: String, canDownload: Bool) {
        self.id = id
        self.name = name
        self.kind = kind
        self.canDownload = canDownload
    }
}

/// Phone activity reports omit the shell invocation and its output.
public struct CommandReport: Sendable, Equatable {
    public enum State: String, Sendable {
        case running, pending, succeeded, failed, denied, stopped, skipped, reported
    }

    public let state: State
    public let reportedAt: Date?

    public init(_ state: State, reportedAt: Date? = nil) {
        self.state = state
        self.reportedAt = reportedAt
    }
}

public enum ReplyBlock: Sendable, Equatable {
    public struct Action: Sendable, Equatable {
        public let title, symbol: String
        public let details: [String]
        public let running, failed: Bool

        public let files: [ReportedFile]
        public let command: CommandReport?

        public init(_ title: String, symbol: String, details: [String], running: Bool, failed: Bool,
                    files: [ReportedFile] = [], command: CommandReport? = nil) {
            self.command = command
            self.files = files
            self.title = title
            self.symbol = symbol
            self.details = details
            self.running = running
            self.failed = failed
        }
    }

    case text(String)
    case activity([Action])
}

public struct ChatMessage: Identifiable, Sendable, Equatable {
    public enum Role: String, Sendable, Decodable { case user, assistant }
    public let id, chatID, text: String
    public let role: Role
    public let fileNames: [String]
    public let artifacts: [ChatArtifact]
    public let blocks: [ReplyBlock]
    public init(id: String, chatID: String, text: String, role: Role,
                artifacts: [ChatArtifact] = [], fileNames: [String] = [], blocks: [ReplyBlock] = []) {
        self.blocks = blocks
        self.fileNames = fileNames
        self.artifacts = artifacts
        self.id = id
        self.chatID = chatID
        self.text = text
        self.role = role
    }
}

public func isRemoteID(_ value: String) -> Bool {
    (1...160).contains(value.utf8.count) && value.utf8.allSatisfy {
        (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95
    }
}

public struct ChatDetail: Sendable, Equatable {
    public let summary: ChatSummary
    public let messages: [ChatMessage]
    public let stopRunId: String?
    public let agents: [AgentSummary]
    public let canSend: Bool
    public let question: ChatQuestion?
    public let pendingText, pendingUpdate: String?
    public let pendingBlocks: [ReplyBlock]
    public let canSteer: Bool
    public var canStop: Bool { stopRunId != nil }

    public init(summary: ChatSummary, messages: [ChatMessage], canStop: Bool = false, stopRunId: String? = nil,
                agents: [AgentSummary] = [], canSend: Bool = false,
                question: ChatQuestion? = nil, pendingText: String? = nil,
                pendingUpdate: String? = nil, canSteer: Bool = false, pendingBlocks: [ReplyBlock] = []) {
        self.pendingBlocks = pendingBlocks
        self.question = question
        self.pendingText = pendingText
        self.pendingUpdate = pendingUpdate
        self.canSteer = canSteer && question == nil
        self.agents = agents
        self.canSend = canSend
        self.summary = summary
        self.messages = messages
        self.stopRunId = canStop && summary.status == "running" && stopRunId.map(isRemoteID) == true ? stopRunId : nil
    }
}

public protocol ConvokeClient: Sendable {
    var capabilities: Capabilities { get async }
    func listChats() async throws -> [ChatSummary]
    func chat(id: String) async throws -> ChatDetail
    func send(_ text: String, chatID: String, operationID: UUID) async throws
    func stop(chatID: String, runID: String) async throws
}

public extension ConvokeClient {
    /// A fresh user intent. For reconciliation callers must retain and pass the original UUID.
    func send(_ text: String, chatID: String) async throws {
        try await send(text, chatID: chatID, operationID: UUID())
    }
}

public struct Approval: Decodable, Sendable, Identifiable, Equatable {
    public init(id: String, title: String, agent: String, details: String, justification: String) {
        self.id = id
        self.title = title
        self.agent = agent
        self.details = details
        self.justification = justification
    }
    public let id, title, agent, details, justification: String
}
public enum Decision: String, Sendable, Codable { case allow, deny }
public protocol ApprovalService: Sendable {
    func pending(chatID: String) async throws -> [Approval]
    func decide(_ decision: Decision, approval: Approval, chatID: String) async throws
}
