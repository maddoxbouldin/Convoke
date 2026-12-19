import ConvokeDomain
import Foundation

extension Capabilities {
    public static let preview = Capabilities(version: 1, advertised: [
        "listChats", "readChat", "sendMessage", "stopRun", "resolveApproval"
    ])
}

public actor MockConvokeClient: ConvokeClient, ApprovalService {
    private var sent: Set<UUID> = []
    private var approvals = [Approval(id: "p1", title: "Review sample", agent: "Planner",
                                      details: "Read example.txt", justification: "Prepare a summary")]

    public func pending(chatID: String) async throws -> [Approval] {
        try require(.resolveApproval, chatID: chatID)
        return chatID == summary.id ? approvals : []
    }

    public func decide(_ decision: Decision, approval: Approval, chatID: String) async throws {
        try require(.resolveApproval, chatID: chatID)
        guard chatID == summary.id, let index = approvals.firstIndex(of: approval) else { throw ConvokeError.staleApproval }
        approvals.remove(at: index)
    }

    public let capabilities: Capabilities
    private var runID: String? = "run-1"
    private var messages = [ChatMessage(id: "m1", chatID: "welcome", text: "How can I help?", role: .assistant)]

    private let additionalChats = [
        ChatSummary(id: "notes", title: "Release notes", status: "idle", updatedAt: "2025-12-31T00:00:00Z",
                    project: DesktopProject(id: "mobile", name: "Mobile app")),
        ChatSummary(id: "plan", title: "Launch checklist", status: "idle", updatedAt: "2025-12-30T00:00:00Z",
                    project: DesktopProject(id: "starter", name: "Getting started")),
        ChatSummary(id: "ideas", title: "Ideas", status: "idle", updatedAt: "2025-12-29T00:00:00Z")
    ]

    public init(capabilities: Capabilities = .preview) { self.capabilities = capabilities }

    private var summary: ChatSummary {
        ChatSummary(id: "welcome", title: "Welcome", status: runID == nil ? "idle" : "running", updatedAt: "2026-01-01T00:00:00Z",
                    project: DesktopProject(id: "starter", name: "Getting started"))
    }

    private func require(_ action: Capability, chatID: String? = nil) throws {
        try Task.checkCancellation()
        guard capabilities.supports(action) else { throw ConvokeError.unsupported(action) }
        if let chatID, chatID != summary.id {
            guard additionalChats.contains(where: { $0.id == chatID }) else { throw ConvokeError.chatNotFound }
            if action == .stopRun { throw ConvokeError.staleRun }
        }
    }

    public func listChats() async throws -> [ChatSummary] {
        try require(.listChats)
        return [summary] + additionalChats
    }

    public func chat(id: String) async throws -> ChatDetail {
        try require(.readChat, chatID: id)
        let row = additionalChats.first { $0.id == id } ?? summary
        let agents: [AgentSummary] = id == summary.id && runID != nil ? [
            AgentSummary(id: "sample-planner", name: "Planner", state: approvals.isEmpty ? "Working" : "Waiting"),
            AgentSummary(id: "sample-reviewer", name: "Reviewer", state: "Working")
        ] : []
        return ChatDetail(summary: row, messages: messages.filter { $0.chatID == id },
                          canStop: capabilities.supports(.stopRun), stopRunId: runID,
                          agents: agents, canSend: capabilities.supports(.sendMessage))
    }

    public func send(_ text: String, chatID: String, operationID: UUID) async throws {
        try require(.sendMessage, chatID: chatID)
        guard text.utf16.count <= 20_000 else { throw ConvokeError.tooLong }
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty else { throw ConvokeError.emptyMessage }
        guard sent.insert(operationID).inserted else { throw ConvokeError.duplicate }
        messages.append(ChatMessage(id: "m\(messages.count + 1)", chatID: chatID, text: body, role: .user))
    }

    public func stop(chatID: String, runID: String) async throws {
        try require(.stopRun, chatID: chatID)
        guard self.runID == runID else { throw ConvokeError.staleRun }
        self.runID = nil
        approvals.removeAll()
    }
}
