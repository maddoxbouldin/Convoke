import Foundation
import Testing

@testable import ConvokeNetworking

private let workspaceReply = HTTPReply(
  status: 200, data: Data(#"{"mode":"internet","scope":"workspace","chats":[]}"#.utf8))

private func attachmentInvite() throws -> Invitation {
  try Invitation("https://test-only.trycloudflare.com/remote/#key=" + String(repeating: "a", count: 43))
}

private actor DraftRequestCapture: HTTPTransport {
  private(set) var post: URLRequest?

  func send(_ request: URLRequest, limit: Int) async throws -> HTTPReply {
    if request.httpMethod == "GET" { return workspaceReply }
    post = request
    return HTTPReply(status: 201, data: Data(
      #"{"chat":{"id":"new","title":"Fixture","status":"running","updatedAt":""}}"#.utf8))
  }
}

@Test func creationEncodesLargestInlineFileAndExplicitNullProject() async throws {
  let transport = DraftRequestCapture()
  let client = DesktopClient(transport: transport, credentials: TestVault(), cacheURL: nil)
  try await client.pair(attachmentInvite())
  let operation = UUID()
  let bytes = Data(repeating: 255, count: 1_048_576)
  let caption = String(repeating: "📎", count: 10_000)

  let created = try await client.create(
    caption, projectID: nil, operationID: operation, attachmentName: "fixture.bin", attachmentData: bytes)

  #expect(created.id == "new")
  #expect(await client.delivery(of: operation) == .acknowledged)
  let request = try #require(await transport.post)
  #expect(request.url?.path == "/remote/api/chats")
  let body = try #require(request.httpBody)
  let json = try #require(JSONSerialization.jsonObject(with: body) as? [String: Any])
  #expect(json["text"] as? String == caption)
  #expect(json["clientMessageId"] as? String == operation.uuidString)
  #expect(json["projectId"] is NSNull)
  #expect(json["selection"] == nil)
  let files = try #require(json["attachments"] as? [[String: String]])
  #expect(files.count == 1)
  let file = try #require(files.first)
  #expect(file["name"] == "fixture.bin")
  let encoded = try #require(file["base64"])
  #expect(Data(base64Encoded: encoded) == bytes)
}

@Test func attachmentCreationRejectsInvalidInputAndFencesAmbiguousResponses() async throws {
  let transport = MockTransport([
    .reply(workspaceReply), .reply(HTTPReply(status: 409)), .reply(workspaceReply),
  ])
  let client = DesktopClient(transport: transport, credentials: TestVault(), cacheURL: nil)
  try await client.pair(attachmentInvite())
  let operation = UUID()

  await #expect(throws: ConnectionError.invalidInput) {
    try await client.create(
      "Caption", projectID: nil, operationID: operation,
      attachmentName: "path/file", attachmentData: Data([1]))
  }
  await #expect(throws: ConnectionError.invalidInput) {
    try await client.create(
      "Caption", projectID: nil, operationID: operation,
      attachmentName: "file", attachmentData: Data(count: 1_048_577))
  }
  await #expect(throws: ConnectionError.invalidInput) {
    try await client.create("", projectID: nil, operationID: operation)
  }
  #expect(await client.delivery(of: operation) == .notSubmitted)
  #expect(await transport.methods == ["GET"])

  await #expect(throws: ConnectionError.outcomeUnknown) {
    try await client.create(
      "", projectID: nil, operationID: operation, attachmentName: "file", attachmentData: Data([1]))
  }
  #expect(await client.delivery(of: operation) == .uncertain)
  try await client.refresh()
  await #expect(throws: ConnectionError.duplicate) {
    try await client.create(
      "", projectID: nil, operationID: operation, attachmentName: "file", attachmentData: Data([1]))
  }
  #expect(await transport.methods == ["GET", "POST", "GET"])
}
