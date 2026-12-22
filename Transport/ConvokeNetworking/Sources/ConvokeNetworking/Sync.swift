import Foundation

extension DesktopClient {
  @discardableResult
  public func refresh(chatID: String? = nil, agentID: String? = nil) async throws -> Snapshot {
    guard chatID.map(identifier) ?? true, agentID.map(identifier) ?? true,
      agentID == nil || chatID != nil
    else { throw ConnectionError.invalidInput }
    let token = try begin()
    defer { if active == token { active = nil } }
    do {
      let directory = try await list(token)
      guard active == token else { throw CancellationError() }
      var selected: Chat?
      if let chatID {
        guard directory.chats.contains(where: { $0.id == chatID }) else {
          update(Snapshot(directory: directory, chat: nil, fetchedAt: now()))
          throw ConnectionError.http(404)
        }
        let old = snapshot?.chat?.id == chatID ? snapshot?.chat : nil
        var headers: [String: String] = [:]
        if let version = old?.historyVersion { headers["X-Convoke-History"] = version }
        if let agentID {
          headers["X-Convoke-Agent"] = agentID
          if let lane = old?.agent, lane.id == agentID, lane.messages != nil {
            headers["X-Convoke-Agent-History"] = lane.historyVersion
          }
        }
        let response: Detail = try await json(token, path: "/\(chatID)", headers: headers)
        guard active == token else { throw CancellationError() }
        var chat = response.chat
        guard chat.id == chatID, validVersion(chat.historyVersion) else {
          throw ConnectionError.invalidResponse
        }
        if chat.messages == nil {
          guard old?.historyVersion == chat.historyVersion, let messages = old?.messages else {
            throw ConnectionError.invalidResponse
          }
          chat.messages = messages
          chat.turns = old?.turns
        }
        if var lane = chat.agent {
          guard lane.id == agentID else { throw ConnectionError.invalidResponse }
          if let version = lane.historyVersion {
            guard validVersion(version) else { throw ConnectionError.invalidResponse }
            if lane.messages == nil {
              guard let previous = old?.agent, previous.id == lane.id,
                previous.historyVersion == version, previous.messages != nil
              else {
                throw ConnectionError.invalidResponse
              }
              lane.messages = previous.messages
              lane.turns = previous.turns
            }
          }
          chat.agent = lane
        }
        selected = chat
      }
      try Task.checkCancellation()
      let result = Snapshot(directory: directory, chat: selected, fetchedAt: now())
      update(result)
      state = .online
      return result
    } catch {
      if active == token {
        if state == .online { state = .stale }
        if case ConnectionError.http(404) = error, snapshot?.chat != nil {
          snapshot = nil
          cache.clear()
        }
      }
      throw error
    }
  }

  private func validVersion(_ version: String) -> Bool {
    version.utf8.count == 43 && identifier(version)
  }

  /// One foreground task per selected chat. Cancel when backgrounded or selection changes.
  public func poll(
    chatID: String? = nil, agentID: String? = nil,
    onUpdate: @Sendable (ConnectionState, Snapshot?, Bool) async -> Void
  ) async throws {
    let session = generation
    while !Task.isCancelled && generation == session && trust != nil {
      do { try await refresh(chatID: chatID, agentID: agentID) } catch is CancellationError {
        try Task.checkCancellation()
      } catch ConnectionError.expired {
        if state == .expired { await onUpdate(.expired, nil, true) }
        return
      } catch ConnectionError.invalidInput {
        throw ConnectionError.invalidInput
      } catch ConnectionError.http(404) {
        await onUpdate(state, snapshot, isStale)
        return
      } catch { /* Surface the state and cached snapshot below. */  }
      guard session == generation else { return }
      await onUpdate(state, snapshot, isStale)
      guard trust != nil, generation == session else { return }
      let busy =
        snapshot?.chat?.status == "running"
        || snapshot?.chat?.agents?.contains { $0.status == "running" } == true
      let delay: Duration = state == .online ? .milliseconds(busy ? 1100 : 4500) : .seconds(7)
      try await pause(delay)
    }
    try Task.checkCancellation()
  }

  /// Signed handles are origin-bound. Never follow arbitrary artifact URLs.
  public func download(_ artifact: Artifact, chatID: String) async throws -> Data {
    guard !isStale, let chat = snapshot?.chat, chat.id == chatID,
      chat.messages?.contains(where: {
        $0.artifacts?.contains(where: { $0.id == artifact.id }) == true
      }) == true,
      artifact.id.wholeMatch(of: /[0-9]{1,10}-[0-9]{1,2}-[A-Za-z0-9_-]{22}-[A-Za-z0-9_-]{43}/)
        != nil,
      artifact.url == "/remote/api/chats/\(chatID)/artifacts/\(artifact.id)"
    else {
      throw ConnectionError.invalidInput
    }
    let token = try begin()
    defer { if active == token { active = nil } }
    let result = try await request(
      token, path: "/\(chatID)/artifacts/\(artifact.id)", artifact: true)
    guard result.status == 200 else { throw ConnectionError.invalidResponse }
    return result.data
  }
}

public struct RecordedPatch: Sendable, Decodable {
  public let path, action, patch: String
  public let truncated: Bool
}

extension DesktopClient {
  public func changes(chatID: String, runID: String) async throws -> [RecordedPatch] {
    struct Reply: Decodable { let runId: String; let changes: [RecordedPatch] }
    guard invitation?.origin.scheme == "https", !isStale, identifier(chatID), identifier(runID),
      let chat = snapshot?.chat, chat.id == chatID, chat.turns?[runID]?.id == runID,
      chat.messages?.contains(where: { $0.role == "assistant" && $0.runId == runID }) == true
    else { throw ConnectionError.invalidInput }
    let token = try begin()
    defer { if active == token { active = nil } }
    let response: Reply = try await json(token, path: "/\(chatID)/changes/\(runID)")
    guard response.runId == runID else { throw ConnectionError.invalidResponse }
    return response.changes
  }
}
