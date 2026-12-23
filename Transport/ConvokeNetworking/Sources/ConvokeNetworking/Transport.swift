import Foundation

public struct HTTPReply: Sendable {
  public let status: Int
  public let data: Data
  public let phone: Bool
  public let retryAfter: String?
  public let mime: String?
  public init(
    status: Int, data: Data = Data(), phone: Bool = true,
    retryAfter: String? = nil, mime: String? = "application/json"
  ) {
    self.status = status
    self.data = data
    self.phone = phone
    self.retryAfter = retryAfter
    self.mime = mime
  }
}

public protocol HTTPTransport: Sendable {
  func send(_ request: URLRequest, limit: Int) async throws -> HTTPReply
}

class NoRedirect: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping @Sendable (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}

public final class DesktopTransport: HTTPTransport {
  private let session: URLSession
  public init() {
    session = URLSession(configuration: Self.configuration(), delegate: NoRedirect(), delegateQueue: nil)
  }

  static func configuration(requestTimeout: TimeInterval = 7, resourceTimeout: TimeInterval = 30) -> URLSessionConfiguration {
    let config = URLSessionConfiguration.ephemeral
    config.httpCookieStorage = nil
    config.urlCredentialStorage = nil
    config.urlCache = nil
    config.timeoutIntervalForRequest = requestTimeout
    config.timeoutIntervalForResource = resourceTimeout
    config.httpShouldSetCookies = false
    return config
  }
  deinit { session.invalidateAndCancel() }

  public func send(_ request: URLRequest, limit: Int) async throws -> HTTPReply {
    let (bytes, response) = try await session.bytes(for: request)
    guard let http = response as? HTTPURLResponse, http.url == request.url,
      http.expectedContentLength <= limit
    else {
      bytes.task.cancel()
      throw ConnectionError.invalidResponse
    }
    var data = Data()
    defer { bytes.task.cancel() }
    for try await byte in bytes {
      guard data.count < limit else { throw ConnectionError.invalidResponse }
      if data.count % 8192 == 0 { try Task.checkCancellation() }
      data.append(byte)
    }
    return HTTPReply(
      status: http.statusCode, data: data,
      phone: http.value(forHTTPHeaderField: "X-Convoke-Phone") == "1",
      retryAfter: http.value(forHTTPHeaderField: "Retry-After"), mime: http.mimeType)
  }
}

/// Test double records methods only. Avoid retaining requests, signed paths or headers.
public actor MockTransport: HTTPTransport {
  public enum Step: Sendable {
    case reply(HTTPReply)
    case failure(URLError.Code)
    case suspend
  }
  private var steps: [Step]
  public private(set) var methods: [String] = []
  public init(_ steps: [Step]) { self.steps = steps }
  public func send(_ request: URLRequest, limit: Int) async throws -> HTTPReply {
    methods.append(request.httpMethod ?? "GET")
    guard !steps.isEmpty else { throw ConnectionError.invalidResponse }
    switch steps.removeFirst() {
    case .reply(let response): return response
    case .failure(let code): throw URLError(code)
    case .suspend:
      try await Task.sleep(for: .seconds(60))
      throw URLError(.timedOut)
    }
  }
}
