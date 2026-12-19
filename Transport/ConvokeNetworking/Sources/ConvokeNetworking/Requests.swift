import Foundation

extension DesktopClient {
  func json<T: Decodable>(
    _ token: UUID, path: String, headers: [String: String] = [:],
    body: Data? = nil, success: Int = 200
  ) async throws -> T {
    let reply = try await request(token, path: path, headers: headers, body: body)
    guard reply.status == success, reply.phone, reply.mime == "application/json",
      let value = try? JSONDecoder().decode(T.self, from: reply.data)
    else {
      throw ConnectionError.invalidResponse
    }
    return value
  }

  private func retryDate(_ header: String?) -> Date {
    let base = now()
    if let header {
      if let seconds = UInt32(header) { return base.addingTimeInterval(Double(max(1, seconds))) }
      let formatter = DateFormatter()
      formatter.locale = Locale(identifier: "en_US_POSIX")
      formatter.timeZone = TimeZone(secondsFromGMT: 0)
      formatter.dateFormat = "EEE',' dd MMM yyyy HH':'mm':'ss z"
      if let date = formatter.date(from: header), date > base { return date }
    }
    return base.addingTimeInterval(60)
  }

  private func dispatch(_ request: URLRequest, token: UUID, limit: Int) async throws -> HTTPReply {
    try Task.checkCancellation()
    guard active == token else { throw CancellationError() }
    let job = Task { [transport] in
      try Task.checkCancellation()
      return try await transport.send(request, limit: limit)
    }
    cancelRequest = { job.cancel() }
    defer { if active == token { cancelRequest = nil } }
    let result = await withTaskCancellationHandler(
      operation: { await job.result }, onCancel: { job.cancel() })
    try Task.checkCancellation()
    guard active == token else { throw CancellationError() }
    switch result {
    case .success(let response): return response
    case .failure(let error as URLError):
      switch error.code {
      case .cancelled: throw CancellationError()
      case .timedOut: throw ConnectionError.timeout
      case .notConnectedToInternet, .dataNotAllowed: throw ConnectionError.offline
      case .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed, .networkConnectionLost:
        throw invitation?.mode == .internet
          ? ConnectionError.relayUnavailable : ConnectionError.interrupted
      default: throw ConnectionError.invalidResponse
      }
    case .failure(is CancellationError): throw CancellationError()
    case .failure: throw ConnectionError.invalidResponse
    }
  }

  func request(
    _ token: UUID, path: String, headers: [String: String] = [:],
    body: Data? = nil, artifact: Bool = false
  ) async throws -> HTTPReply {
    guard let invitation else { throw ConnectionError.disconnected }
    try checkAccess()
    let url = invitation.origin.appending(path: "/remote/api/chats" + path)
    var request = URLRequest(
      url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 7)
    if !artifact {
      request.setValue("Bearer " + invitation.bearer, forHTTPHeaderField: "Authorization")
      request.setValue("application/json", forHTTPHeaderField: "Accept")
    }
    for (key, value) in headers { request.setValue(value, forHTTPHeaderField: key) }
    if let body {
      request.httpMethod = "POST"
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = body
    }
    let limit = artifact ? 32 * 1024 * 1024 : 12 * 1024 * 1024
    var attempt = 0
    while true {
      do {
        let reply = try await dispatch(request, token: token, limit: limit)
        guard reply.data.count <= limit else { throw ConnectionError.invalidResponse }
        // Relay or captive portal errors cannot attest to the outcome of a write.
        if body != nil && (!reply.phone || reply.mime != "application/json") {
          throw ConnectionError.outcomeUnknown
        }
        switch reply.status {
        case 200...299: return reply
        case 401 where reply.phone && !artifact:
          try disconnect()
          state = .expired
          throw ConnectionError.expired
        case 403 where reply.phone: throw ConnectionError.forbidden
        case 429:
          let date = retryDate(reply.retryAfter)
          limitedUntil = date
          state = .rateLimited(until: date)
          throw ConnectionError.rateLimited(date)
        case 502, 503, 504, 520...530:
          throw invitation.mode == .internet && !reply.phone
            ? ConnectionError.relayUnavailable : ConnectionError.http(reply.status)
        case 404 where !reply.phone && invitation.mode == .internet:
          throw ConnectionError.relayUnavailable
        default: throw ConnectionError.http(reply.status)
        }
      } catch let error as ConnectionError {
        guard active == token else { throw error }
        let retryable: Bool
        switch error {
        case .relayUnavailable, .timeout, .interrupted, .http(502), .http(503), .http(504):
          retryable = true
        default: retryable = false
        }
        if body == nil && retryable && attempt < 2 {
          attempt += 1
          try await pause(.milliseconds((attempt == 1 ? 250 : 750) + Int.random(in: 0...150)))
          continue
        }
        switch error {
        case .relayUnavailable: state = .relayUnavailable
        case .offline, .interrupted, .timeout: state = .offline
        case .rateLimited: break
        default: state = .stale
        }
        throw error
      }
    }
  }
}
