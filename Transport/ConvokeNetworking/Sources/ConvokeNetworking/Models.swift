import Foundation
import CryptoKit

public enum Mode: String, Codable, Sendable { case lan, internet }

public enum ConnectionError: Error, Equatable, Sendable {
  case invalidInvitation, untrustedNetwork, invalidInput, invalidResponse, expired, forbidden
  case rateLimited(Date)
  case http(Int)
  case offline, timeout, interrupted, relayUnavailable
  case disconnected, stale, busy, duplicate, storage, outcomeUnknown
}

public struct Directory: Codable, Sendable {
  public let workbench, liveUpdates, deliveryReceipts: Bool?
  public let chats: [Summary]
  public let mode: Mode
  public let scope: String?
  public let projects: [DesktopProjectChoice]?
}

public struct Summary: Codable, Identifiable, Sendable {
  public let id, title, updatedAt, status: String
  public let sidebarStatus: String?
}

public struct Chat: Codable, Identifiable, Sendable {
  public let id, title, updatedAt, status, historyVersion: String
  public let sidebarStatus, activity, pendingText, pendingUpdate: String?
  public internal(set) var messages: [Message]?
  public internal(set) var turns: [String: Turn]?
  public let turn: Turn?
  public let agents: [Agent]?
  public internal(set) var agent: Lane?
  public let queue: [Queued]?
  public let queuePaused, canStop, canSteer, canChangeModel: Bool?
  public let stopRunId: String?
  public let question: Question?
  public let permissions: Permissions?
  public let model: DesktopDisplay?
}

public struct Queued: Codable, Sendable {
  public let id, text: String
  public let steering: Bool
  public let version: Int
  public let fileNames: [String]?
}

public struct Agent: Codable, Identifiable, Sendable {
  public let id, label, status: String
  public let model: DesktopDisplay?
}

public struct Lane: Codable, Sendable {
  public let id, assignment, text: String
  public let historyVersion, activity, update: String?
  public let canSend: Bool?
  public internal(set) var messages: [Message]?
  public internal(set) var turns: [String: Turn]?
  public let turn: Turn?
}

public struct Turn: Codable, Sendable {
  public let id, status, agentId: String
  public let events: [Activity]
}

public struct Activity: Codable, Sendable {
  public struct File: Codable, Sendable {
    public let action, path: String
    public let added, removed: Int?
  }
  public struct TaskItem: Codable, Sendable {
    public let status, text: String
  }
  public let type: String
  public let text, status, title, kind, path: String?
  public let callId, sectionId, activityId, commandId, phase: String?
  public let at, updatedAt: String?
  public let exitCode: Int?
  public let files: [File]?
  public let items: [TaskItem]?
  public let listing: Bool?
}

public struct Message: Codable, Identifiable, Sendable {
  public let id, role, text, createdAt: String
  public let runId, followUpMode: String?
  public let artifacts: [Artifact]?
  public let fileNames: [String]?
}

public struct Artifact: Codable, Sendable, Equatable, CustomStringConvertible, CustomReflectable {
  let id: String
  let url: String?
  public var downloadable: Bool { url != nil && kind != "folder" }
  public var reference: String {
    SHA256.hash(data: Data(id.utf8)).map { String(format: "%02x", $0) }.joined()
  }
  public let name, kind: String
  public var description: String { "Artifact(redacted)" }
  public var customMirror: Mirror { Mirror(self, children: [:]) }
}

public struct Question: Codable, Sendable, Equatable {
  public internal(set) var artifacts: [Artifact]? = nil
  public let runId, prompt: String
  public let questionId: String?
  public let options: [String]?
  public let recommended: Int?
  public let answerPending: Bool?
}

public struct Permissions: Codable, Sendable {
  public let accessMode: String
  public let granted: Bool
  public let runId: String?
  public let approvals: [Approval]
}

public struct Approval: Codable, Sendable, Equatable {
  public let id, title, agent, details, justification: String
}

public enum Decision: String, Encodable, Sendable { case allow, deny }

public struct Snapshot: Codable, Sendable {
  public let directory: Directory
  public let chat: Chat?
  public let fetchedAt: Date

  // Local identity only. Never accept a cache identity from the wire or from disk.
  private enum CodingKeys: String, CodingKey { case directory, chat, fetchedAt }
  public internal(set) var historyID = UUID()

  public func leadChat(reusing previous: UUID?) -> Chat? {
    guard var lead = chat else { return nil }
    lead.agent = nil
    if previous == historyID {
      lead.messages = nil
      lead.turns = nil
    }
    return lead
  }
}

struct Detail: Decodable { var chat: Chat }
struct Receipt: Decodable { let accepted: Bool }
struct PermissionReceipt: Decodable { let permissions: Permissions }
