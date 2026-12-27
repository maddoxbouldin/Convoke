import Foundation

private struct ToolRequest<Value: Encodable>: Encodable {
  let clientID: UUID
  let action: String
  let input: Value
}

extension DesktopClient {
  public func workbench<Input: Encodable & Sendable>(
    _ feature: String, action: String, chatID: String, input: Input
  ) async throws -> Data {
    guard feature == "git" || feature == "terminal", identifier(chatID), identifier(action),
          snapshot?.directory.workbench == true,
          snapshot?.directory.chats.contains(where: { $0.id == chatID }) == true
    else { throw ConnectionError.forbidden }
    let body = try JSONEncoder().encode(ToolRequest(clientID: generation, action: action, input: input))
    return try await postWorkspace("/\(chatID)/workbench/\(feature)", body: body)
  }

  public func registerActivity(_ token: Data?, background: Bool) async throws {
    guard snapshot?.directory.liveUpdates == true else { throw ConnectionError.forbidden }
    let value: Any = token.map { $0.map { String(format: "%02x", $0) }.joined() as Any } ?? NSNull()
    activitySequence += 1
    let body = try JSONSerialization.data(withJSONObject: [
      "clientID": generation.uuidString, "token": value, "background": background, "sequence": activitySequence
    ])
    let response = try await postWorkspace("/live-activity", body: body)
    guard try JSONDecoder().decode([String: Bool].self, from: response)["accepted"] == true else {
      throw ConnectionError.invalidResponse
    }
  }

  // Keep PTY reads independent of chat polling and sends. A lost write
  // response is ambiguous, so never retry a POST at this layer.
  private func postWorkspace(_ path: String, body: Data) async throws -> Data {
    try Task.checkCancellation()
    try checkAccess()
    guard let invitation, trust != nil, invitation.origin.scheme == "https",
          snapshot?.directory.scope == "workspace", snapshot?.directory.mode == .internet
    else { throw ConnectionError.forbidden }
    guard body.count <= 32768 else { throw ConnectionError.invalidInput }
    guard workspaceRequests.count < 10 else { throw ConnectionError.busy }
    let session = generation
    let id = UUID()
    let limit = 3 * 1024 * 1024
    let url = invitation.origin.appending(path: "/remote/api/chats" + path)
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData,
                             timeoutInterval: path == "/live-activity" ? 3 : 45)
    request.httpMethod = "POST"
    request.httpBody = body
    request.setValue("Bearer " + invitation.bearer, forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    let job = Task { [transport, request] in
      try Task.checkCancellation()
      return try await transport.send(request, limit: limit)
    }
    workspaceRequests[id] = job
    defer { workspaceRequests[id] = nil }
    let reply = try await withTaskCancellationHandler {
      try await job.value
    } onCancel: { job.cancel() }
    try Task.checkCancellation()
    guard session == generation, workspaceRequests[id] != nil, self.invitation?.origin == invitation.origin
    else { throw CancellationError() }
    guard reply.phone, reply.mime == "application/json", reply.data.count <= limit else {
      throw ConnectionError.outcomeUnknown
    }
    switch reply.status {
    case 200: return reply.data
    case 401:
      try disconnect()
      state = .expired
      throw ConnectionError.expired
    case 403: throw ConnectionError.forbidden
    default: throw ConnectionError.http(reply.status)
    }
  }
}
