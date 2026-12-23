import Foundation
import Testing

@testable import ConvokeNetworking

private let fixtureKey = String(repeating: "b", count: 43)
private let fixtureOrigin = "https://screen-fixture.trycloudflare.com"
private let fixtureLink = fixtureOrigin + "/remote/#key=" + fixtureKey
private let workspace = #"{"chats":[],"mode":"internet","scope":"workspace"}"#
private let catalog = #"{"displays":[{"id":"Fixture1","label":"Display 1","width":1920,"height":1080,"primary":true}],"fps":12,"bandwidthKbps":4000,"maxWidth":1600,"quality":75}"#

@Test func screenFrameReaderHandlesSplitHeadersAndMultipleFramesPerChunk() throws {
  let packet = Data([0, 0, 0, 3, 10, 11, 12, 0, 0, 0, 1, 13])
  for boundary in 0...packet.count {
    var reader = ScreenFrameReader()
    var frames: [Data] = []
    try reader.append(packet.prefix(boundary)) { frames.append($0) }
    try reader.append(packet.dropFirst(boundary)) { frames.append($0) }
    try reader.finish()
    #expect(frames == [Data([10, 11, 12]), Data([13])])
  }
}

@Test func screenFrameReaderRejectsInvalidLengthsAndIncompleteFrames() throws {
  for length in [Data([0, 0, 0, 0]), Data([0, 64, 0, 1]), Data([255, 255, 255, 255])] {
    var reader = ScreenFrameReader()
    #expect(throws: RemoteScreenError.invalidFrame) { try reader.append(length) { _ in } }
  }
  for partial in [Data([0, 0, 0]), Data([0, 0, 0, 2, 1])] {
    var reader = ScreenFrameReader()
    try reader.append(partial) { _ in }
    #expect(throws: RemoteScreenError.invalidFrame) { try reader.finish() }
  }
  var reader = ScreenFrameReader()
  try reader.append(Data([0, 64, 0, 0])) { _ in }
  var size: Int?
  try reader.append(Data(repeating: 0, count: ScreenFrameReader.maximumSize)) { size = $0.count }
  #expect(size == ScreenFrameReader.maximumSize)
  try reader.finish()
}

@Test func disabledOrUnsupportedScreenRoutesPreservePairing() async throws {
  for (status, expected): (Int, RemoteScreenError) in [
    (403, .disabled), (404, .unavailable), (409, .displayChanged), (503, .captureUnavailable),
  ] {
    let transport = MockTransport([
      .reply(HTTPReply(status: 200, data: Data(workspace.utf8))),
      .reply(HTTPReply(status: status)),
    ])
    let client = DesktopClient(transport: transport, credentials: TestVault(), cacheURL: nil)
    try await client.pair(Invitation(fixtureLink))
    await #expect(throws: expected) { try await client.screenCatalog() }
    #expect(await client.state == .online)
    #expect(await client.pairedOrigin != nil)
  }
}

@Test func screenResponsesRequireConvokeMarkerAndExpectedContentType() throws {
  for (phone, mime) in [(false, "application/octet-stream"), (true, "text/html")] {
    #expect(throws: ConnectionError.invalidResponse) {
      try validateScreenReply(status: 200, phone: phone, mime: mime,
                              expecting: "application/octet-stream", retryAfter: nil)
    }
  }
}

@Test func unmarkedRevocationPreservesPairingAndMarkedRevocationEndsIt() async throws {
  let transport = MockTransport([
    .reply(HTTPReply(status: 200, data: Data(workspace.utf8))),
    .reply(HTTPReply(status: 401, phone: false)),
    .reply(HTTPReply(status: 401)),
  ])
  let client = DesktopClient(transport: transport, credentials: TestVault(), cacheURL: nil)
  try await client.pair(Invitation(fixtureLink))
  await #expect(throws: ConnectionError.invalidResponse) { try await client.screenCatalog() }
  #expect(await client.state == .online)
  await #expect(throws: ConnectionError.expired) { try await client.screenCatalog() }
  #expect(await client.state == .expired)
  #expect(await client.pairedOrigin == nil)
}

@Test func screenRequestsRequireHTTPSAndWorkspaceScope() async throws {
  let source = "http://192.168.1.2:54321/remote/#key=" + fixtureKey
  let local = MockTransport([
    .reply(HTTPReply(status: 200, data: Data(#"{"chats":[],"mode":"lan","scope":"workspace"}"#.utf8)))
  ])
  let localClient = DesktopClient(transport: local, credentials: TestVault(), cacheURL: nil)
  try await localClient.pair(Invitation(source), trustedLAN: true)
  await #expect(throws: RemoteScreenError.requiresHTTPS) { try await localClient.screenCatalog() }
  #expect(await local.methods == ["GET"])

  let scoped = MockTransport([
    .reply(HTTPReply(status: 200, data: Data(#"{"chats":[],"mode":"internet"}"#.utf8)))
  ])
  let scopedClient = DesktopClient(transport: scoped, credentials: TestVault(), cacheURL: nil)
  try await scopedClient.pair(Invitation(fixtureLink))
  await #expect(throws: RemoteScreenError.requiresWorkspace) { try await scopedClient.screenCatalog() }
  #expect(await scoped.methods == ["GET"])
}

@Test func disconnectCancelsLiveScreenAndStreamDoesNotBlockChats() async throws {
  let transport = ScreenFixtureTransport()
  let client = DesktopClient(transport: transport, credentials: TestVault(), cacheURL: nil)
  try await client.pair(Invitation(fixtureLink))
  let list = try await client.screenCatalog()
  #expect(list.displays.map(\.id) == ["Fixture1"])
  await #expect(throws: ConnectionError.invalidInput) { try await client.watchScreen("../privacy") { _ in } }

  let (frames, emitter) = AsyncStream.makeStream(of: Data.self)
  let viewing = Task {
    defer { emitter.finish() }
    try await client.watchScreen("Fixture1") { _ = emitter.yield($0) }
  }
  var iterator = frames.makeAsyncIterator()
  #expect(await iterator.next() == Data([1, 2, 3]))
  let snapshot = try await client.refresh()
  #expect(snapshot.directory.scope == "workspace")
  try await client.disconnect()
  await #expect(throws: CancellationError.self) { try await viewing.value }
}

private actor ScreenFixtureTransport: ScreenTransport {
  func send(_ request: URLRequest, limit: Int) async throws -> HTTPReply {
    if request.url?.path == "/remote/api/chats" {
      return HTTPReply(status: 200, data: Data(workspace.utf8))
    }
    try verify(request, path: "/remote/api/chats/screens", accept: "application/json")
    return HTTPReply(status: 200, data: Data(catalog.utf8))
  }

  func streamScreen(_ request: URLRequest, receive: @Sendable (Data) async throws -> Void) async throws {
    try verify(request, path: "/remote/api/chats/screens/Fixture1", accept: "application/octet-stream")
    try await receive(Data([1, 2, 3]))
    try await Task.sleep(for: .seconds(3))
  }

  private func verify(_ request: URLRequest, path: String, accept: String) throws {
    guard request.url == URL(string: fixtureOrigin + path), request.httpMethod == "GET",
          request.value(forHTTPHeaderField: "Authorization") == "Bearer " + fixtureKey,
          request.value(forHTTPHeaderField: "Accept") == accept
    else { throw ConnectionError.invalidInput }
  }
}
