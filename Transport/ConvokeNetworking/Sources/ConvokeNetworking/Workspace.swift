import Foundation

private struct Draft: Encodable {
  let text: String
  let projectId: String?
  let clientMessageId: String
  let selection: DesktopSelection?
  let attachments: [InlineAttachment]?

  enum Key: CodingKey { case text, projectId, clientMessageId, selection, attachments }

  func encode(to encoder: Encoder) throws {
    var fields = encoder.container(keyedBy: Key.self)
    try fields.encode(text, forKey: .text)
    // Desktop distinguishes a missing projectId from explicit null.
    try fields.encode(projectId, forKey: .projectId)
    try fields.encode(clientMessageId, forKey: .clientMessageId)
    try fields.encodeIfPresent(selection, forKey: .selection)
    try fields.encodeIfPresent(attachments, forKey: .attachments)
  }
}

private struct Created: Decodable { let chat: Summary }
private struct Renamed: Decodable { let title: String }
private struct Changed: Decodable { let model: DesktopDisplay }

extension DesktopClient {
  private func current(_ chatID: String) throws -> Chat {
    guard !isStale, let chat = snapshot?.chat, chat.id == chatID, identifier(chatID)
    else { throw ConnectionError.stale }
    return chat
  }

  private func workspace() throws -> Directory {
    guard !isStale, let directory = snapshot?.directory else { throw ConnectionError.stale }
    guard directory.scope == "workspace" else { throw ConnectionError.forbidden }
    return directory
  }

  private func checkSelection(_ choice: DesktopSelection, chatID: String?) throws {
    guard let catalog, catalog.chatID == chatID, catalog.value.permits(choice)
    else { throw ConnectionError.forbidden }
  }

  /// A nil target requests draft choices, which grant no access to existing chats.
  public func models(chatID: String?) async throws -> DesktopCatalog {
    let path: String
    if let chatID {
      let chat = try current(chatID)
      guard chat.canChangeModel == true, chat.status != "running" else {
        throw ConnectionError.forbidden
      }
      path = "/\(chatID)/model"
    } else {
      _ = try workspace()
      path = "/models"
    }
    let token = try begin()
    catalog = nil
    defer { if active == token { active = nil } }
    let result: DesktopCatalog = try await json(token, path: path)
    guard active == token else { throw CancellationError() }
    guard result.valid else { throw ConnectionError.invalidResponse }
    guard !isStale else { throw ConnectionError.stale }
    catalog = (chatID, result)
    return result
  }

  public func create(
    _ text: String, projectID: String?, selection: DesktopSelection? = nil, operationID: UUID
  ) async throws -> Summary {
    try await create(text, projectID: projectID, selection: selection, operationID: operationID,
      attachment: nil)
  }

  /// A first message with one inline file may carry an empty caption.
  public func create(
    _ text: String, projectID: String?, selection: DesktopSelection? = nil, operationID: UUID,
    attachmentName: String, attachmentData: Data
  ) async throws -> Summary {
    try await create(text, projectID: projectID, selection: selection, operationID: operationID,
      attachment: InlineAttachment(name: attachmentName, data: attachmentData))
  }

  private func create(
    _ text: String, projectID: String?, selection: DesktopSelection?, operationID: UUID,
    attachment: InlineAttachment?
  ) async throws -> Summary {
    let directory = try workspace()
    if let projectID {
      guard identifier(projectID), directory.projects?.contains(where: { $0.id == projectID }) == true
      else { throw ConnectionError.invalidInput }
    }
    if let selection { try checkSelection(selection, chatID: nil) }
    guard text.utf16.count <= 20_000,
      attachment != nil || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else { throw ConnectionError.invalidInput }
    let draft = Draft(text: text, projectId: projectID, clientMessageId: operationID.uuidString,
      selection: selection, attachments: attachment.map { [$0] })
    let encoder = JSONEncoder()
    if attachment != nil { encoder.outputFormatting = .withoutEscapingSlashes }
    let result: Created = try await commit("prompt/" + operationID.uuidString, path: "",
      data: encoder.encode(draft), success: 201, inlineAttachment: attachment != nil,
      validate: { identifier($0.chat.id) })
    return result.chat
  }

  public func rename(chatID: String, title: String, operationID: UUID) async throws {
    _ = try current(chatID)
    let value = title.trimmingCharacters(in: .whitespacesAndNewlines)
    guard (1...120).contains(value.utf16.count) else { throw ConnectionError.invalidInput }
    let _: Renamed = try await commit("prompt/" + operationID.uuidString,
      path: "/\(chatID)/rename", data: JSONEncoder().encode(["title": value]),
      validate: { $0.title == value })
  }

  public func open(chatID: String, operationID: UUID) async throws {
    let directory = try workspace()
    guard identifier(chatID), directory.chats.contains(where: { $0.id == chatID })
    else { throw ConnectionError.stale }
    let _: Receipt = try await commit("prompt/" + operationID.uuidString,
      path: "/\(chatID)/open", data: Data(), validate: { $0.accepted })
  }

  public func changeModel(chatID: String, selection: DesktopSelection, operationID: UUID) async throws {
    let chat = try current(chatID)
    guard chat.canChangeModel == true, chat.status != "running" else {
      throw ConnectionError.forbidden
    }
    try checkSelection(selection, chatID: chatID)
    let _: Changed = try await commit("prompt/" + operationID.uuidString,
      path: "/\(chatID)/model", data: JSONEncoder().encode(selection))
  }

  public func changeAccess(
    chatID: String, runID: String, accessMode: String, operationID: UUID
  ) async throws {
    let chat = try current(chatID)
    guard identifier(runID), chat.permissions?.granted == true, chat.permissions?.runId == runID,
      ["ask", "auto", "full"].contains(accessMode)
    else { throw ConnectionError.forbidden }
    let _: PermissionReceipt = try await commit("prompt/" + operationID.uuidString,
      path: "/\(chatID)/permissions",
      data: JSONEncoder().encode(["runId": runID, "accessMode": accessMode]))
  }
}
