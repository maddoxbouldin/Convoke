import Foundation

// A maximum-size frame at the desktop's minimum bandwidth can take about 67 seconds.
let screenIdleTimeout: TimeInterval = 90

protocol ScreenTransport: HTTPTransport {
  func streamScreen(_ request: URLRequest, receive: @Sendable (Data) async throws -> Void) async throws
}

struct ScreenHTTPError: Error {
  let status: Int
  let phone: Bool
  let retryAfter: String?
}

func validateScreenReply(status: Int, phone: Bool, mime: String?, expecting: String, retryAfter: String?) throws {
  guard status == 200 else { throw ScreenHTTPError(status: status, phone: phone, retryAfter: retryAfter) }
  guard phone, mime == expecting else { throw ConnectionError.invalidResponse }
}

/// Each frame is a four-byte big-endian length followed by a JPEG.
struct ScreenFrameReader {
  static let maximumSize = 4 * 1024 * 1024
  private var headerBytes = 0
  private var length = 0
  private var frame = Data()

  mutating func append(_ bytes: Data, receive: (Data) -> Void) throws {
    var cursor = bytes.startIndex
    while cursor < bytes.endIndex {
      if headerBytes < 4 {
        length = (length << 8) | Int(bytes[cursor])
        cursor += 1
        headerBytes += 1
        if headerBytes == 4, !(1...Self.maximumSize).contains(length) {
          throw RemoteScreenError.invalidFrame
        }
      } else {
        let end = cursor + min(length - frame.count, bytes.endIndex - cursor)
        frame.append(contentsOf: bytes[cursor..<end])
        cursor = end
        if frame.count == length {
          let complete = frame
          self = ScreenFrameReader()
          receive(complete)
        }
      }
    }
  }

  func finish() throws {
    guard headerBytes == 0 else { throw RemoteScreenError.invalidFrame }
  }
}

extension DesktopTransport: ScreenTransport {
  func streamScreen(_ request: URLRequest, receive: @Sendable (Data) async throws -> Void) async throws {
    let (frames, continuation) = AsyncThrowingStream.makeStream(of: Data.self, bufferingPolicy: .bufferingNewest(1))
    let delegate = ScreenDataDelegate(url: request.url, frames: continuation)
    let session = URLSession(configuration: Self.configuration(requestTimeout: screenIdleTimeout,
                                                               resourceTimeout: 24 * 60 * 60),
                             delegate: delegate, delegateQueue: nil)
    defer { session.invalidateAndCancel() }
    let task = session.dataTask(with: request)
    try await withTaskCancellationHandler {
      try Task.checkCancellation()
      task.resume()
      var started = false
      do {
        for try await frame in frames {
          try Task.checkCancellation()
          try await receive(frame)
          started = true
        }
      } catch let error as URLError where started && error.code == .networkConnectionLost {
        throw RemoteScreenError.ended
      }
      try Task.checkCancellation()
    } onCancel: {
      task.cancel()
    }
  }
}

private final class ScreenDataDelegate: NoRedirect, URLSessionDataDelegate, @unchecked Sendable {
  let url: URL?
  let frames: AsyncThrowingStream<Data, any Error>.Continuation
  // URLSession's serial delegate queue owns this parser.
  private var reader = ScreenFrameReader()

  init(url: URL?, frames: AsyncThrowingStream<Data, any Error>.Continuation) {
    self.url = url
    self.frames = frames
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                  completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void) {
    do {
      guard let http = response as? HTTPURLResponse, http.url == url else { throw ConnectionError.invalidResponse }
      try validateScreenReply(status: http.statusCode, phone: http.value(forHTTPHeaderField: "X-Convoke-Phone") == "1",
                              mime: http.mimeType, expecting: "application/octet-stream",
                              retryAfter: http.value(forHTTPHeaderField: "Retry-After"))
      completionHandler(.allow)
    } catch {
      frames.finish(throwing: error)
      completionHandler(.cancel)
    }
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    do { try reader.append(data) { _ = frames.yield($0) } }
    catch {
      frames.finish(throwing: error)
      dataTask.cancel()
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
    do {
      if let error { throw error }
      try reader.finish()
      frames.finish()
    } catch {
      frames.finish(throwing: error)
    }
  }
}
