import Foundation
import ConvokeDomain
import struct ConvokeNetworking.Artifact
import struct ConvokeNetworking.Turn

/// One instance per pairing. The transport validates status, origin and X-Convoke-Phone first.
public struct DesktopV1: Sendable {
    public let chats: [ChatSummary]
    public let workspace: Bool
    let projects: [DesktopProject]
    let recognized: Bool

    private struct Index: Decodable {
        let chats: [ChatSummary]
        let mode: String
        let scope: String?
        struct Project: Decodable { let id, name: String }
        let projects: [Project]?
    }

    public init(index: Data) throws {
        try self.init(index: index, pairing: UUID())
    }

    init(index: Data, pairing: UUID) throws {
        self.pairing = pairing
        let list = try JSONDecoder().decode(Index.self, from: index)
        guard list.chats.allSatisfy({ isRemoteID($0.id) }),
              Set(list.chats.map(\.id)).count == list.chats.count else { throw ConvokeError.incompatible }
        chats = list.chats
        recognized = ["lan", "internet"].contains(list.mode) && (list.scope == nil || list.scope == "workspace")
        workspace = recognized && list.scope == "workspace"
        let choices = workspace ? list.projects ?? [] : []
        guard Set(choices.map(\.id)).count == choices.count,
              choices.allSatisfy({ isRemoteID($0.id) }) else { throw ConvokeError.incompatible }
        projects = choices.compactMap { DesktopProject(id: $0.id, name: $0.name) }
    }

    public struct Snapshot: Sendable {
        public let detail: ChatDetail
        public let capabilities: Capabilities
        public let historyVersion: String
        public let approvals: [Approval]
        let canWrite, canOpen: Bool
        fileprivate let pairing: UUID
    }
    private let pairing: UUID

    private struct Envelope: Decodable { let chat: Row }
    private struct Row: Decodable {
        struct Message: Decodable {
            let runId: String?
            let id, text: String
            let role: ChatMessage.Role
            let artifacts: [Artifact]?
            let fileNames: [String]?
        }
        struct Permissions: Decodable {
            let granted: Bool
            let approvals: [Approval]
        }
        struct Question: Decodable {
            let artifacts: [Artifact]?
            let runId, prompt: String
            let questionId: String?
            let options: [String]?
            let recommended: Int?
            let answerPending: Bool?
        }
        let id, title, status, updatedAt, historyVersion: String
        let sidebarStatus: String?
        struct Worker: Decodable { let id, label, status: String }
        let agents: [Worker]?
        let messages: [Message]?
        let turns: [String: Turn]?
        let turn: Turn?
        let canStop, canSteer, canChangeModel, queuePaused: Bool?
        let pendingText, pendingUpdate: String?
        let stopRunId: String?
        let permissions: Permissions?
        let question: Question?
    }

    public func decode(_ data: Data, requestedID: String, cached: Snapshot? = nil,
                       writable: Bool = true) throws -> Snapshot {
        let row = try JSONDecoder().decode(Envelope.self, from: data).chat
        guard row.id == requestedID, chats.contains(where: { $0.id == row.id }),
              !row.historyVersion.isEmpty else { throw ConvokeError.incompatible }
        let messages: [ChatMessage]
        if let payload = row.messages {
            messages = try payload.map { message in
                let items = (message.artifacts ?? []).map(\.domain)
                guard Set(items.map(\.id)).count == items.count else { throw ConvokeError.incompatible }
                return ChatMessage(id: message.id, chatID: row.id, text: message.text,
                                   role: message.role, artifacts: items, fileNames: message.fileNames ?? [],
                                   blocks: roleBlocks(message.role, message.runId, in: row.turns,
                                                      agent: "lead", text: message.text))
            }
        } else if let cached, cached.pairing == pairing, cached.detail.summary.id == row.id,
                  cached.historyVersion == row.historyVersion {
            messages = cached.detail.messages
        } else {
            throw ConvokeError.incompatible
        }
        let summary = ChatSummary(id: row.id, title: row.title, status: row.status,
                                  updatedAt: row.updatedAt, sidebarStatus: row.sidebarStatus)
        let agents = (row.agents ?? []).map { AgentSummary(id: $0.id, name: $0.label, state: $0.status) }
        guard Set(agents.map(\.id)).count == agents.count, agents.allSatisfy({ isRemoteID($0.id) }),
              Set(messages.map(\.id)).count == messages.count else { throw ConvokeError.incompatible }
        let known = writable && recognized && ["idle", "running", "completed", "waiting_for_input", "failed", "cancelled"].contains(row.status)
        var question: ChatQuestion?
        if let item = row.question, isRemoteID(item.runId), item.questionId.map(isRemoteID) != false,
           !item.prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let options = item.options ?? []
            let images = (item.artifacts ?? []).filter { $0.kind == "image" }.map(\.domain)
            guard Set(images.map(\.id)).count == images.count else { throw ConvokeError.incompatible }
            question = ChatQuestion(runId: item.runId, questionId: item.questionId, prompt: item.prompt,
                                    options: options, recommended: item.recommended.flatMap { options.indices.contains($0) ? $0 : nil },
                                    answerPending: item.answerPending == true, artifacts: images)
        }
        let canSteer = known && row.status == "running" && row.canSteer == true
            && row.question == nil && row.queuePaused != true
        let detail = ChatDetail(summary: summary, messages: messages,
                                canStop: known && row.canStop == true, stopRunId: row.stopRunId,
                                agents: agents, canSend: known && row.question == nil, question: question,
                                pendingText: row.pendingText, pendingUpdate: row.pendingUpdate, canSteer: canSteer,
                                pendingBlocks: row.turn?.replyBlocks(agent: "lead", text: row.pendingText,
                                                                     update: row.pendingUpdate) ?? [])
        var features: [Capability] = [.listChats, .readChat]
        var approvals: [Approval] = []
        if known {
            if detail.canSend { features.append(.sendMessage) }
            if detail.canStop { features.append(.stopRun) }
            if canSteer { features.append(.steer) }
            if row.status != "running", row.canChangeModel == true, row.question == nil { features.append(.changeModel) }
            if let grant = row.permissions, grant.granted {
                // The wire decision identifies the target by ID alone.
                let byID = Dictionary(grouping: grant.approvals, by: \.id)
                // At Desktop's field limits the phone cannot distinguish a complete request
                // from a truncated one. Leave those decisions on the desktop.
                approvals = grant.approvals.filter {
                    isRemoteID($0.id) && byID[$0.id]?.count == 1 && $0.id.utf16.count < 96
                        && $0.title.utf16.count < 180 && $0.agent.utf16.count < 100
                        && $0.details.utf16.count < 10_000 && $0.justification.utf16.count < 500
                }
                if !approvals.isEmpty { features.append(.resolveApproval) }
            }
            if let question, !question.answerPending { features.append(.answerQuestion) }
        }
        return Snapshot(detail: detail, capabilities: Capabilities(version: 1, advertised: features.map(\.rawValue)),
                        historyVersion: row.historyVersion, approvals: approvals, canWrite: known,
                        canOpen: known && workspace, pairing: pairing)
    }
}

extension Artifact {
    var domain: ChatArtifact {
        ChatArtifact(id: reference, name: name, kind: kind, canDownload: downloadable && kind != "folder")
    }
}
