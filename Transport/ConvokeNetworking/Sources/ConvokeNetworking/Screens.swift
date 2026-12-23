import Foundation

public struct RemoteDisplay: Decodable, Identifiable, Sendable {
  public let id: String
  public let label: String
  public let width: Int
  public let height: Int
  public let primary: Bool
}

public struct RemoteScreenCatalog: Decodable, Sendable {
  public let displays: [RemoteDisplay]
  public let fps: Double
  public let bandwidthKbps: Int
  public let maxWidth: Int
  public let quality: Int
}

public enum RemoteScreenError: Error, Equatable, Sendable {
  case requiresHTTPS, requiresWorkspace, disabled, unavailable, displayChanged, captureUnavailable
  case ended, invalidFrame
}

extension DesktopClient {
  public func screenCatalog() async throws -> RemoteScreenCatalog {
    try await performScreenRequest(path: "/screens", mime: "application/json") { transport, request in
      let limit = 64 * 1024
      let reply = try await transport.send(request, limit: limit)
      try validateScreenReply(status: reply.status, phone: reply.phone, mime: reply.mime,
                              expecting: "application/json", retryAfter: reply.retryAfter)
      guard reply.data.count <= limit,
            let catalog = try? JSONDecoder().decode(RemoteScreenCatalog.self, from: reply.data),
            Set(catalog.displays.map(\.id)).count == catalog.displays.count,
            catalog.displays.allSatisfy({ identifier($0.id) && $0.width > 0 && $0.height > 0 })
      else { throw ConnectionError.invalidResponse }
      return catalog
    }
  }

  public func watchScreen(_ id: String, receive: @Sendable @escaping (Data) async throws -> Void) async throws {
    guard identifier(id) else { throw ConnectionError.invalidInput }
    try await performScreenRequest(path: "/screens/\(id)", mime: "application/octet-stream",
                                   timeout: screenIdleTimeout) { transport, request in
      guard let streaming = transport as? any ScreenTransport else { throw RemoteScreenError.unavailable }
      try await streaming.streamScreen(request, receive: receive)
    }
    throw RemoteScreenError.ended
  }

  private func performScreenRequest<Value: Sendable>(
    path: String, mime: String, timeout: TimeInterval = 7,
    perform: @Sendable @escaping (any HTTPTransport, URLRequest) async throws -> Value
  ) async throws -> Value {
    try Task.checkCancellation()
    guard trust != nil, let invitation else { throw ConnectionError.disconnected }
    guard invitation.origin.scheme == "https" else { throw RemoteScreenError.requiresHTTPS }
    guard snapshot?.directory.scope == "workspace" else { throw RemoteScreenError.requiresWorkspace }
    try checkAccess()

    var request = URLRequest(url: invitation.origin.appending(path: "/remote/api/chats" + path),
                             cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
    request.setValue("Bearer " + invitation.bearer, forHTTPHeaderField: "Authorization")
    request.setValue(mime, forHTTPHeaderField: "Accept")
    let requestToSend = request

    // Screen reads have their own lifetime so a live view cannot block chat operations.
    screenRequest?.cancel()
    let id = UUID()
    let job = Task { [transport] in
      try Task.checkCancellation()
      return try await perform(transport, requestToSend)
    }
    screenRequest = (id, { job.cancel() })
    defer { if screenRequest?.id == id { screenRequest = nil } }
    let result = await withTaskCancellationHandler(operation: { await job.result }, onCancel: { job.cancel() })
    try Task.checkCancellation()
    guard screenRequest?.id == id else { throw CancellationError() }

    do { return try result.get() }
    catch let response as ScreenHTTPError {
      switch (response.status, response.phone) {
      case (401, true):
        try disconnect()
        state = .expired
        throw ConnectionError.expired
      case (403, true): throw RemoteScreenError.disabled
      case (404, true): throw RemoteScreenError.unavailable
      case (409, true): throw RemoteScreenError.displayChanged
      case (503, true): throw RemoteScreenError.captureUnavailable
      case (429, _):
        let date = retryDate(response.retryAfter)
        limitedUntil = date
        state = .rateLimited(until: date)
        throw ConnectionError.rateLimited(date)
      case (404, false), (502...504, false), (520...530, false): throw ConnectionError.relayUnavailable
      default: throw ConnectionError.invalidResponse
      }
    } catch let error as URLError {
      switch error.code {
      case .cancelled: throw CancellationError()
      case .timedOut: throw ConnectionError.timeout
      case .notConnectedToInternet, .dataNotAllowed: throw ConnectionError.offline
      case .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed, .networkConnectionLost:
        throw ConnectionError.relayUnavailable
      default: throw ConnectionError.invalidResponse
      }
    }
  }
}
