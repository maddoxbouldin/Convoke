import Foundation

extension DesktopClient {
  func cancelPreviews() {
    for task in previewRequests.values { task.cancel() }
    previewRequests.removeAll()
  }

  // Independent of the command queue. Only a current, signed image on the paired
  // HTTPS origin can be read. The desktop rechecks the grant before streaming.
  public func imagePreview(reference: String, chatID: String, messageID: String?) async throws -> Data {
    let session = generation
    while previewRequests.count >= 2 {
      try await Task.sleep(for: .milliseconds(100))
    }
    try Task.checkCancellation()
    try checkAccess()
    guard generation == session, let origin = invitation?.origin, origin.scheme == "https",
          let file = currentImage(reference: reference, chatID: chatID, messageID: messageID)
    else { throw ConnectionError.stale }
    let limit = 32 * 1024 * 1024
    let url = origin.appending(path: "/remote/api/chats/\(chatID)/artifacts/\(file.id)")
    let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
    let id = UUID()
    let task = Task(priority: .utility) { [transport] in
      try Task.checkCancellation()
      return try await transport.send(request, limit: limit)
    }
    previewRequests[id] = task
    defer { previewRequests[id] = nil }
    let reply = try await withTaskCancellationHandler {
      try await task.value
    } onCancel: { task.cancel() }
    try Task.checkCancellation()
    guard generation == session, previewRequests[id] != nil, invitation?.origin == origin,
          currentImage(reference: reference, chatID: chatID, messageID: messageID) == file
    else { throw ConnectionError.stale }
    guard reply.status == 200, !reply.data.isEmpty, reply.data.count <= limit,
          reply.mime?.hasPrefix("image/") == true || reply.mime == "application/octet-stream"
    else { throw ConnectionError.invalidResponse }
    return reply.data
  }

  private func currentImage(reference: String, chatID: String, messageID: String?) -> Artifact? {
    guard !isStale, identifier(chatID), let snapshot, let chat = snapshot.chat, chat.id == chatID,
          snapshot.directory.mode == .internet,
          snapshot.directory.scope == nil || snapshot.directory.scope == "workspace",
          snapshot.directory.chats.contains(where: { $0.id == chatID }) else { return nil }
    let items: [Artifact]?
    if let messageID {
      items = chat.messages?.first(where: { $0.id == messageID })?.artifacts
    } else {
      guard let question = chat.question, question.answerPending != true else { return nil }
      items = question.artifacts
    }
    guard let file = items?.first(where: { $0.reference == reference }),
          file.kind == "image" || (file.kind == "file" && ["png", "jpg", "jpeg", "heic", "heif", "webp", "gif", "avif"]
            .contains((file.name as NSString).pathExtension.lowercased())),
          file.id.hasPrefix("q-") == (messageID == nil),
          file.id.wholeMatch(of: /(?:q|[0-9]{1,10})-[0-9]{1,2}-[A-Za-z0-9_-]{22}-[A-Za-z0-9_-]{43}/) != nil,
          file.url == "/remote/api/chats/\(chatID)/artifacts/\(file.id)" else { return nil }
    return file
  }
}
