import Foundation

public enum Delivery: Sendable, Equatable { case notSubmitted, uncertain, acknowledged }

public enum QueueAction: Sendable {
  case steer
  case edit(String)
  case remove
}

private struct Revision: Encodable {
  let version: Int
  let text: String?
}

struct InlineAttachment: Encodable {
  // Keep in sync with ConvokeDomain.AttachmentLimits in the independent app package.
  static let maxBytes = 1_048_576

  let name: String
  let base64: Data

  init(name: String, data: Data) throws {
    guard (1...Self.maxBytes).contains(data.count), name.utf16.count <= 255,
      !["", ".", ".."].contains(name.trimmingCharacters(in: .whitespacesAndNewlines)),
      name.rangeOfCharacter(from: .controlCharacters.union(CharacterSet(charactersIn: "/\\"))) == nil
    else { throw ConnectionError.invalidInput }
    self.name = name
    self.base64 = data
  }
}

private struct Prompt: Encodable {
  let text: String
  let deliveryId: String?
  let questionRunId, questionId, followUpMode: String?
  let attachments: [InlineAttachment]?
}
private struct PromptLookup: Decodable {
  let pending: Bool?
  let status: Int?
  struct Result: Decodable { let accepted: Bool? }
  let data: Result?
}
private struct Action: Encodable {
  let id: String
  let decision: Decision
}

extension DesktopClient {
  public func delivery(of operationID: UUID) -> Delivery {
    delivery("prompt/" + operationID.uuidString)
  }

  public func delivery(chatID: String, approvalID: String) -> Delivery {
    delivery("approval/\(chatID)/\(approvalID)")
  }

  private func delivery(_ key: String) -> Delivery {
    guard let trust else { return .notSubmitted }
    let hash = trust.fingerprint(key)
    if trust.uncertain.contains(hash) { return .uncertain }
    return trust.issued.contains(hash) ? .acknowledged : .notSubmitted
  }

  /// Allocate one UUID per user intent. Keep it stable across taps and reconnects.
  public func send(
    _ text: String, chatID: String, operationID: UUID,
    agentID: String? = nil, answering question: Question? = nil, steer: Bool = false
  ) async throws {
    try await sendPrompt(
      text, chatID: chatID, operationID: operationID, agentID: agentID, answering: question,
      steer: steer)
  }

  /// A single inline file may carry an empty caption. Never retry a lost receipt.
  public func sendAttachment(
    _ text: String, name: String, data: Data, chatID: String, operationID: UUID
  ) async throws {
    try await sendPrompt(
      text, chatID: chatID, operationID: operationID,
      attachment: InlineAttachment(name: name, data: data))
  }

  private func sendPrompt(
    _ text: String, chatID: String, operationID: UUID,
    agentID: String? = nil, answering question: Question? = nil, steer: Bool = false,
    attachment: InlineAttachment? = nil
  ) async throws {
    let key = "prompt/" + operationID.uuidString
    guard delivery(key) == .notSubmitted else { throw ConnectionError.duplicate }
    guard !isStale, let chat = snapshot?.chat, chat.id == chatID else {
      throw ConnectionError.stale
    }
    guard text.utf16.count <= 20_000,
      attachment != nil || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else {
      throw ConnectionError.invalidInput
    }
    var path = "/\(chatID)"
    if let agentID {
      guard identifier(agentID), agentID != "lead", chat.agent?.id == agentID,
        chat.agent?.canSend == true, question == nil
      else { throw ConnectionError.forbidden }
      path += "/agents/\(agentID)"
    }
    if let question {
      guard question == chat.question, question.answerPending != true, identifier(question.runId),
        question.questionId.map(identifier) ?? true
      else { throw ConnectionError.stale }
    }
    if agentID == nil && question == nil && chat.question != nil { throw ConnectionError.stale }
    if steer {
      guard agentID == nil, question == nil, chat.canSteer == true, chat.queuePaused != true
      else { throw ConnectionError.forbidden }
    }
    let deliveryID = snapshot?.directory.deliveryReceipts == true
      ? operationID.uuidString.replacingOccurrences(of: "-", with: "").lowercased() : nil
    let body = Prompt(
      text: text, deliveryId: deliveryID, questionRunId: question?.runId, questionId: question?.questionId,
      followUpMode: steer ? "steer" : nil, attachments: attachment.map { [$0] })
    let encoder = JSONEncoder()
    if attachment != nil { encoder.outputFormatting = .withoutEscapingSlashes }
    let owner = generation
    do {
      try await submit(
        key, path: path + "/messages", data: encoder.encode(body), inlineAttachment: attachment != nil)
    } catch ConnectionError.outcomeUnknown {
      guard let deliveryID, owner == generation, delivery(key) == .uncertain else {
        throw ConnectionError.outcomeUnknown
      }
      try await confirmPrompt(key, deliveryID: deliveryID, owner: owner)
    }
  }

  // Ask the same authenticated session for a positive receipt. A missing or
  // evicted receipt is never evidence that a second submission would be safe.
  private func confirmPrompt(_ key: String, deliveryID: String, owner: UUID) async throws {
    let token = try begin()
    defer { if active == token { active = nil } }
    for delay in [0, 350, 900, 1750] {
      if delay > 0 { try await pause(.milliseconds(delay)) }
      guard generation == owner, active == token else { throw CancellationError() }
      let lookup: PromptLookup
      do {
        lookup = try await json(token, path: "/receipts/" + deliveryID, body: Data())
      } catch ConnectionError.expired { throw ConnectionError.expired }
      catch { throw ConnectionError.outcomeUnknown }
      if lookup.pending == true { continue }
      guard lookup.status == 202, lookup.data?.accepted == true,
            generation == owner, active == token, var record = trust else {
        throw ConnectionError.outcomeUnknown
      }
      record.uncertain.remove(record.fingerprint(key))
      try persist(record)
      return
    }
    throw ConnectionError.outcomeUnknown
  }

  public func decide(_ decision: Decision, approval: Approval, chatID: String) async throws {
    let key = "approval/\(chatID)/\(approval.id)"
    guard delivery(key) == .notSubmitted else { throw ConnectionError.duplicate }
    guard !isStale, let chat = snapshot?.chat, chat.id == chatID else {
      throw ConnectionError.stale
    }
    guard identifier(approval.id), approval.id.utf16.count < 96,
      approval.title.utf16.count < 180, approval.agent.utf16.count < 100,
      approval.details.utf16.count < 10_000, approval.justification.utf16.count < 500,
      let permissions = chat.permissions, permissions.granted,
      permissions.approvals.contains(approval)
    else { throw ConnectionError.forbidden }
    let body = Action(id: approval.id, decision: decision)
    try await submit(
      key, path: "/\(chatID)/approvals", data: JSONEncoder().encode(body), approval: true)
  }

  public func stop(chatID: String, runID: String) async throws {
    guard !isStale, let chat = snapshot?.chat, chat.id == chatID,
      identifier(runID), chat.canStop == true, chat.stopRunId == runID
    else { throw ConnectionError.stale }
    try await submit(
      "stop/\(chatID)/\(runID)", path: "/\(chatID)/stop", data: Data(),
      headers: ["X-Convoke-Run": runID])
  }

  public func changeQueue(_ action: QueueAction, chatID: String, messageID: String, version: Int)
    async throws
  {
    guard !isStale, let chat = snapshot?.chat, chat.id == chatID,
      identifier(messageID), (0...9_007_199_254_740_991).contains(version),
      let matches = chat.queue?.filter({ $0.id == messageID }), matches.count == 1,
      let entry = matches.first, entry.version == version, !entry.steering
    else { throw ConnectionError.stale }
    guard entry.fileNames?.isEmpty != false else { throw ConnectionError.forbidden }
    let key = "queue/\(chatID)/\(messageID)/\(version)"
    let path = "/\(chatID)/queue/\(messageID)"
    switch action {
    case .steer:
      guard chat.canSteer == true, chat.queuePaused != true else { throw ConnectionError.forbidden }
      try await submit(key, path: path + "/steer", data: Data())
    case .edit(let text):
      guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
        text.utf16.count <= 20_000
      else { throw ConnectionError.invalidInput }
      let data = try JSONEncoder().encode(Revision(version: version, text: text))
      try await submit(key, path: path + "/edit", data: data, success: 200)
    case .remove:
      let data = try JSONEncoder().encode(Revision(version: version, text: nil))
      try await submit(key, path: path + "/remove", data: data, success: 200)
    }
  }

  private func submit(
    _ key: String, path: String, data: Data, approval: Bool = false,
    headers: [String: String] = [:], success: Int = 202, inlineAttachment: Bool = false
  ) async throws {
    if approval {
      let _: PermissionReceipt = try await commit(key, path: path, data: data)
    } else {
      let _: Receipt = try await commit(key, path: path, data: data, headers: headers,
        success: success, inlineAttachment: inlineAttachment, validate: { $0.accepted })
    }
  }

  func commit<Result: Decodable & Sendable>(
    _ key: String, path: String, data: Data, headers: [String: String] = [:],
    success: Int = 200, inlineAttachment: Bool = false, validate: (Result) -> Bool = { _ in true }
  ) async throws -> Result {
    // 2 MiB covers 1 MiB of base64-encoded input and the largest escaped caption and name.
    let limit = inlineAttachment ? 2 * 1024 * 1024 : 120_512
    guard data.count <= limit else { throw ConnectionError.invalidInput }
    let token = try begin()
    defer { if active == token { active = nil } }
    guard var record = trust else { throw ConnectionError.disconnected }
    let hash = record.fingerprint(key)
    guard record.issued.insert(hash).inserted else { throw ConnectionError.duplicate }
    record.uncertain.insert(hash)
    // Commit the fence before dispatch. A crash or lost response cannot enable a replay.
    try persist(record)
    state = .stale
    do {
      let result: Result = try await json(
        token, path: path, headers: headers, body: data, success: success)
      guard validate(result) else { throw ConnectionError.invalidResponse }
      guard active == token else { throw CancellationError() }
      record.uncertain.remove(hash)
      try persist(record)
      return result
    } catch is CancellationError { throw CancellationError() } catch let error as ConnectionError {
      guard active == token else { throw error }
      // Creation can fail after opening the chat. Keep its fence on ambiguous conflicts.
      if path.isEmpty && (error == .http(409) || error == .http(503)) {
        throw ConnectionError.outcomeUnknown
      }
      switch error {
      case .http(503) where path.hasSuffix("/messages"), .http(404), .forbidden, .http(400), .http(409), .http(413), .http(415), .rateLimited:
        record.issued.remove(hash)
        record.uncertain.remove(hash)
        try persist(record)
        throw error
      case .storage: throw error
      default: throw ConnectionError.outcomeUnknown
      }
    }
  }
}
