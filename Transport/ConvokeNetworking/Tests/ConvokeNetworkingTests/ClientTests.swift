import Foundation
import Testing

@testable import ConvokeNetworking

private let dummy = String(repeating: "a", count: 43)
private let relay = "https://test-only.trycloudflare.com/remote/#key=" + dummy
private let lan = "http://192.168.1.2:54321/remote/#key=" + dummy
private func response(_ text: String) -> MockTransport.Step {
  .reply(HTTPReply(status: 200, data: Data(text.utf8)))
}
private let directory = response(
  #"{"mode":"internet","chats":[{"id":"a","title":"Fixture","updatedAt":"","status":"idle"}]}"#)
private func detail(_ messages: Bool = true, granted: Bool = true) -> MockTransport.Step {
  let history =
    messages ? #""messages":[{"id":"1","role":"user","text":"fixture","createdAt":""}],"# : ""
  return response(
    """
    {"chat":{"id":"a","title":"Fixture","updatedAt":"","status":"idle","historyVersion":"\(dummy)",
    \(history)"permissions":{"accessMode":"ask","granted":\(granted),"approvals":[
    {"id":"action","title":"test","agent":"","details":"","justification":""}]}}}
    """)
}

private func make(_ transport: MockTransport, _ vault: TestVault = TestVault(), cache: URL? = nil)
  -> DesktopClient
{
  DesktopClient(
    transport: transport, credentials: vault, cacheURL: cache,
    pause: { _ in try Task.checkCancellation() })
}

@Test func historyIdentityFollowsOnlyValidatedReuse() async throws {
  let client = make(MockTransport([directory, directory, detail(), directory, detail(false), directory, detail()]))
  try await client.pair(Invitation(relay))
  let original = try await client.refresh(chatID: "a")
  let delta = try await client.refresh(chatID: "a")
  #expect(delta.historyID == original.historyID)
  #expect(delta.leadChat(reusing: original.historyID)?.messages == nil)
  #expect(delta.chat?.messages?.first?.text == "fixture")
  let replacement = try await client.refresh(chatID: "a")
  #expect(replacement.historyID != original.historyID)
  #expect(replacement.leadChat(reusing: original.historyID)?.messages?.first?.text == "fixture")
}

@Test func strictInvitations() throws {
  for bad in [
    "http://127.0.0.1:54321", "https://test-only.trycloudflare.com.evil",
    "http://example.com:54321",
    "http://192.168.1.2:80", "http://8.8.8.8:55555", "https://foo@x.trycloudflare.com",
    "https://a.b.trycloudflare.com", "https://x.trycloudflare.com?key=wrong",
  ] {
    #expect(throws: ConnectionError.invalidInvitation) {
      try Invitation(bad + "/remote/#key=" + dummy)
    }
  }
  for bad in [relay + "&key=" + dummy, relay + "&chat=../", String(relay.dropLast()), relay + "\n"]
  {
    #expect(throws: ConnectionError.invalidInvitation) { try Invitation(bad) }
  }
  let invite = try Invitation(relay + "&chat=a")
  #expect(invite.chatID == "a")
  #expect(!String(reflecting: invite).contains(dummy))
}

@Test func malformedAndInactive() async throws {
  for step: MockTransport.Step in [
    response("{"), response("{}"), .reply(HTTPReply(status: 200, phone: false)),
    .reply(HTTPReply(status: 401)), .reply(HTTPReply(status: 302)),
  ] {
    let vault = TestVault()
    let transport = MockTransport([step])
    let client = make(transport, vault)
    await #expect(throws: ConnectionError.self) { try await client.pair(Invitation(relay)) }
    #expect(vault.read() == nil)
    #expect(await transport.methods.count == 1)
  }
}

@Test func expiration() async throws {
  let vault = TestVault()
  let client = make(MockTransport([directory, .reply(HTTPReply(status: 401))]), vault)
  try await client.pair(Invitation(relay))
  await #expect(throws: ConnectionError.expired) { try await client.refresh() }
  #expect(await client.state == .expired)
  #expect(await client.snapshot == nil)
  #expect(vault.read() == nil)
}

@Test func boundedFailures() async throws {
  for (step, expected): (MockTransport.Step, ConnectionError) in [
    (.reply(HTTPReply(status: 530, phone: false)), .relayUnavailable),
    (.failure(.timedOut), .timeout), (.failure(.networkConnectionLost), .relayUnavailable),
  ] {
    let transport = MockTransport([directory, step, step, step])
    let client = make(transport)
    try await client.pair(Invitation(relay))
    await #expect(throws: expected) { try await client.refresh() }
    #expect(await transport.methods.count == 4)
    #expect(await client.isStale)
  }
}

@Test func cooldown() async throws {
  let transport = MockTransport([directory, .reply(HTTPReply(status: 429, retryAfter: "60"))])
  let fixed = Date()
  let client = DesktopClient(
    transport: transport, credentials: TestVault(), cacheURL: nil, now: { fixed })
  try await client.pair(Invitation(relay))
  for _ in 0..<2 {
    await #expect(throws: ConnectionError.rateLimited(fixed.addingTimeInterval(60))) {
      try await client.refresh()
    }
  }
  #expect(await transport.methods.count == 2)
}

@Test func offlineRestorationAndRevocation() async throws {
  let file = URL.temporaryDirectory.appending(path: UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: file) }
  let vault = TestVault()
  let client = make(
    MockTransport([directory, directory, detail(), directory, detail(false)]), vault, cache: file)
  try await client.pair(Invitation(relay))
  try await client.refresh(chatID: "a")
  let result = try await client.refresh(chatID: "a")
  #expect(result.chat?.messages?.count == 1)
  let encrypted = try Data(contentsOf: file)
  #expect(encrypted.range(of: Data("fixture".utf8)) == nil)
  let restored = make(MockTransport([]), vault, cache: file)
  try await restored.restore()
  #expect(await restored.snapshot?.chat?.messages?.count == 1)
  #expect(await restored.isStale)
  try await restored.disconnect()
  #expect(vault.read() == nil)
  #expect(!FileManager.default.fileExists(atPath: file.path))
}

@Test func interruptedPromptSurvivesRestart() async throws {
  let vault = TestVault()
  let transport = MockTransport([
    directory, directory, detail(), .failure(.networkConnectionLost), directory, detail(),
  ])
  let client = make(transport, vault)
  try await client.pair(Invitation(relay))
  try await client.refresh(chatID: "a")
  let id = UUID()
  await #expect(throws: ConnectionError.outcomeUnknown) {
    try await client.send("Test", chatID: "a", operationID: id)
  }
  let resumed = make(transport, vault)
  try await resumed.restore()
  try await resumed.refresh(chatID: "a")
  #expect(await resumed.delivery(of: id) == .uncertain)
  await #expect(throws: ConnectionError.duplicate) {
    try await resumed.send("Test", chatID: "a", operationID: id)
  }
  #expect(await transport.methods.filter { $0 == "POST" }.count == 1)
}

@Test func approvalDoesNotReplay() async throws {
  let transport = MockTransport([
    directory, directory, detail(), .failure(.timedOut), directory, detail(),
  ])
  let client = make(transport)
  try await client.pair(Invitation(relay))
  let data = try await client.refresh(chatID: "a")
  let approval = try #require(data.chat?.permissions?.approvals.first)
  await #expect(throws: ConnectionError.outcomeUnknown) {
    try await client.decide(.allow, approval: approval, chatID: "a")
  }
  await client.networkChanged(available: false)
  await client.networkChanged(available: true)
  try await client.refresh(chatID: "a")
  await #expect(throws: ConnectionError.duplicate) {
    try await client.decide(.deny, approval: approval, chatID: "a")
  }
  #expect(await transport.methods.filter { $0 == "POST" }.count == 1)
}

@Test func lanRequiresConfirmation() async throws {
  let transport = MockTransport([response(#"{"mode":"lan","chats":[]}"#)])
  let client = make(transport)
  await #expect(throws: ConnectionError.untrustedNetwork) { try await client.pair(Invitation(lan)) }
  try await client.pair(Invitation(lan), trustedLAN: true)
  await client.networkChanged(available: true)
  await #expect(throws: ConnectionError.untrustedNetwork) { try await client.refresh() }
  #expect(await transport.methods.count == 1)
}

@Test func relayRenewalPreservesFence() async throws {
  let transport = MockTransport([
    directory, directory, detail(),
    .reply(
      HTTPReply(
        status: 202,
        data: Data(#"{"accepted":true}"#.utf8))), directory, directory, detail(),
  ])
  let client = make(transport)
  try await client.pair(Invitation(relay))
  try await client.refresh(chatID: "a")
  let id = UUID()
  try await client.send("Test", chatID: "a", operationID: id)
  let replacement = relay.replacingOccurrences(of: "test-only", with: "new")
  let unrelated = replacement.replacingOccurrences(
    of: dummy, with: String(repeating: "z", count: 43))
  await #expect(throws: ConnectionError.invalidInvitation) {
    try await client.renewRelay(Invitation(unrelated))
  }
  try await client.renewRelay(Invitation(replacement))
  try await client.refresh(chatID: "a")
  #expect(await client.pairedOrigin?.host == "new.trycloudflare.com")
  #expect(await client.delivery(of: id) == .acknowledged)
  await #expect(throws: ConnectionError.duplicate) {
    try await client.send("Test", chatID: "a", operationID: id)
  }
  #expect(await transport.methods == ["GET", "GET", "GET", "POST", "GET", "GET", "GET"])
}

@Test func deniedApproval() async throws {
  let transport = MockTransport([directory, directory, detail(granted: false)])
  let client = make(transport)
  try await client.pair(Invitation(relay))
  let data = try await client.refresh(chatID: "a")
  let approval = try #require(data.chat?.permissions?.approvals.first)
  await #expect(throws: ConnectionError.forbidden) {
    try await client.decide(.allow, approval: approval, chatID: "a")
  }
  #expect(await transport.methods.count == 3)
}

@Test func cancellationAfterDispatch() async throws {
  let transport = MockTransport([directory, directory, detail(), .suspend])
  let client = make(transport)
  try await client.pair(Invitation(relay))
  try await client.refresh(chatID: "a")
  let id = UUID()
  let pending = Task { try await client.send("Test", chatID: "a", operationID: id) }
  while await transport.methods.count < 4 { await Task.yield() }
  pending.cancel()
  await #expect(throws: CancellationError.self) { try await pending.value }
  #expect(await client.delivery(of: id) == .uncertain)
  #expect(await transport.methods.count == 4)
}

@Test func cancelInFlight() async throws {
  let transport = MockTransport([directory, .suspend])
  let client = make(transport)
  try await client.pair(Invitation(relay))
  let pending = Task { try await client.refresh() }
  while await transport.methods.count < 2 { await Task.yield() }
  try await client.disconnect()
  await #expect(throws: CancellationError.self) { try await pending.value }
  #expect(await client.state == .disconnected)
  #expect(await client.snapshot == nil)
}

@Test func lanBackgroundAndRestoreRequireFreshConfirmation() async throws {
  let local = response(#"{"mode":"lan","chats":[]}"#)
  let transport = MockTransport([local, .suspend, local, local])
  let vault = TestVault()
  let client = make(transport, vault)
  try await client.pair(Invitation(lan), trustedLAN: true)
  let pending = Task { try await client.refresh() }
  while await transport.methods.count < 2 { await Task.yield() }
  await client.networkChanged(available: false)
  await #expect(throws: CancellationError.self) { try await pending.value }
  await client.confirmTrustedLAN()
  await client.networkChanged(available: true)
  #expect(await client.state == .needsLANConfirmation)
  await #expect(throws: ConnectionError.untrustedNetwork) { try await client.refresh() }
  await client.confirmTrustedLAN()
  try await client.refresh()
  let restored = make(transport, vault)
  try await restored.restore()
  await #expect(throws: ConnectionError.untrustedNetwork) { try await restored.refresh() }
  #expect(await transport.methods.count == 3)
  await restored.confirmTrustedLAN()
  try await restored.refresh()
  #expect(await restored.state == .online)
}

@Test func relayRecoveryKeepsInterruptedWriteUncertain() async throws {
  let transport = MockTransport([directory, directory, detail(), .suspend, directory, detail()])
  let client = make(transport)
  try await client.pair(Invitation(relay))
  try await client.refresh(chatID: "a")
  let id = UUID()
  let pending = Task { try await client.send("Test", chatID: "a", operationID: id) }
  while await transport.methods.count < 4 { await Task.yield() }
  await client.networkChanged(available: false)
  await #expect(throws: CancellationError.self) { try await pending.value }
  await client.networkChanged(available: true)
  #expect(await client.isStale)
  try await client.refresh(chatID: "a")
  #expect(await client.delivery(of: id) == .uncertain)
  await #expect(throws: ConnectionError.duplicate) {
    try await client.send("Test", chatID: "a", operationID: id)
  }
  #expect(await transport.methods.filter { $0 == "POST" }.count == 1)
}

@Test(arguments: [404, 503]) func markedSendRejection(_ status: Int) async throws {
  let transport = MockTransport([directory, directory, detail(), .reply(HTTPReply(status: status))])
  let client = make(transport)
  try await client.pair(Invitation(relay))
  try await client.refresh(chatID: "a")
  let id = UUID()
  await #expect(throws: ConnectionError.http(status)) {
    try await client.send("Test", chatID: "a", operationID: id)
  }
  #expect(await client.delivery(of: id) == .notSubmitted)
}

@Test(arguments: [404, 409, 429, 503]) func unmarkedErrorsNeverReleaseSend(_ status: Int) async throws {
  let transport = MockTransport([
    directory, directory, detail(), .reply(HTTPReply(status: status, phone: false)),
  ])
  let client = make(transport)
  try await client.pair(Invitation(relay))
  try await client.refresh(chatID: "a")
  let id = UUID()
  await #expect(throws: ConnectionError.outcomeUnknown) {
    try await client.send("Test", chatID: "a", operationID: id)
  }
  #expect(await client.delivery(of: id) == .uncertain)
}

@Test func creationConflictDoesNotReplay() async throws {
  let workspace = response(#"{"mode":"internet","scope":"workspace","chats":[]}"#)
  let transport = MockTransport([workspace, .reply(HTTPReply(status: 409)), workspace])
  let client = make(transport)
  try await client.pair(Invitation(relay))
  let id = UUID()
  await #expect(throws: ConnectionError.invalidInput) {
    try await client.create("Test", projectID: "unlisted", operationID: id)
  }
  await #expect(throws: ConnectionError.outcomeUnknown) {
    try await client.create("Test", projectID: nil, operationID: id)
  }
  try await client.refresh()
  await #expect(throws: ConnectionError.duplicate) {
    try await client.create("Test", projectID: nil, operationID: id)
  }
  #expect(await transport.methods == ["GET", "POST", "GET"])
}

@Test func changedGrantCannotChangeAccess() async throws {
  let transport = MockTransport([directory, directory, detail(granted: false)])
  let client = make(transport)
  try await client.pair(Invitation(relay))
  try await client.refresh(chatID: "a")
  await #expect(throws: ConnectionError.forbidden) {
    try await client.changeAccess(chatID: "a", runID: "old", accessMode: "auto", operationID: UUID())
  }
  await #expect(throws: ConnectionError.forbidden) {
    try await client.open(chatID: "a", operationID: UUID())
  }
  #expect(await transport.methods == ["GET", "GET", "GET"])
}

@Test func stoppingForegroundMonitorRevokesLAN() async throws {
  let local = response(#"{"mode":"lan","chats":[]}"#)
  let transport = MockTransport([local, local])
  let client = make(transport)
  try await client.pair(Invitation(lan), trustedLAN: true)
  let (paths, events) = AsyncStream.makeStream(of: Bool.self)
  let task = Task { await client.observeNetwork(paths) }
  events.yield(true)
  events.finish()
  await task.value
  #expect(await client.state == .offline)
  await #expect(throws: ConnectionError.offline) { try await client.refresh() }
  await client.networkChanged(available: true)
  await #expect(throws: ConnectionError.untrustedNetwork) { try await client.refresh() }
  await client.confirmTrustedLAN()
  try await client.refresh()
  #expect(await transport.methods == ["GET", "GET"])
}

@Test func attachedQueueItemsStayReadOnly() async throws {
  let attached = response(
    """
    {"chat":{"id":"a","title":"Fixture","updatedAt":"","status":"running","historyVersion":"\(dummy)",
    "messages":[{"id":"1","role":"user","text":"","createdAt":"","fileNames":["fixture.pdf"]}],
    "canSteer":true,"queue":[{"id":"q","text":"","version":1,"steering":false,"fileNames":["fixture.png"]}]}}
    """)
  let transport = MockTransport([directory, directory, attached])
  let client = make(transport)
  try await client.pair(Invitation(relay))
  let snapshot = try await client.refresh(chatID: "a")
  #expect(snapshot.chat?.messages?.first?.fileNames == ["fixture.pdf"])
  #expect(snapshot.chat?.queue?.first?.fileNames == ["fixture.png"])
  for action in [QueueAction.steer, .edit("updated"), .remove] {
    await #expect(throws: ConnectionError.forbidden) {
      try await client.changeQueue(action, chatID: "a", messageID: "q", version: 1)
    }
  }
  #expect(await transport.methods == ["GET", "GET", "GET"])
}

@Test func inlineAttachmentLimitsAndAcknowledgement() async throws {
  let transport = MockTransport([
    directory, directory, detail(),
    .reply(HTTPReply(status: 202, data: Data(#"{"accepted":true}"#.utf8))),
  ])
  let client = make(transport)
  try await client.pair(Invitation(relay))
  try await client.refresh(chatID: "a")
  let id = UUID()
  let one = Data([1])
  let longName = String(repeating: "📎", count: 128)
  for name in ["", " ", ".", "..", "a/b", "a\\b", "a\n", "a\0", "a\u{7f}", longName] {
    await #expect(throws: ConnectionError.invalidInput) {
      try await client.sendAttachment("", name: name, data: one, chatID: "a", operationID: id)
    }
  }
  for data in [Data(), Data(count: 1_048_577)] {
    await #expect(throws: ConnectionError.invalidInput) {
      try await client.sendAttachment("", name: "a", data: data, chatID: "a", operationID: id)
    }
  }
  let caption = String(repeating: "📎", count: 10_000)
  await #expect(throws: ConnectionError.invalidInput) {
    try await client.sendAttachment(caption + "a", name: "a", data: one, chatID: "a", operationID: id)
  }
  await #expect(throws: ConnectionError.invalidInput) {
    try await client.send("", chatID: "a", operationID: id)
  }
  await #expect(throws: ConnectionError.invalidInput) {
    let _: Receipt = try await client.commit("ordinary", path: "/a/messages", data: Data(count: 120_513))
  }
  #expect(await client.delivery(of: id) == .notSubmitted)

  // 0xff generates long runs of '/' in base64. JSON escaping must not double the wire size.
  try await client.sendAttachment(
    caption, name: String(repeating: "a", count: 255), data: Data(repeating: 255, count: 1_048_576),
    chatID: "a", operationID: id)
  #expect(await client.delivery(of: id) == .acknowledged)
  await #expect(throws: ConnectionError.duplicate) {
    try await client.send("Test", chatID: "a", operationID: id)
  }
  #expect(await transport.methods == ["GET", "GET", "GET", "POST"])
}

@Test func attachmentRequiresSelectedChatWithoutQuestion() async throws {
  let question = response("""
    {"chat":{"id":"a","title":"","updatedAt":"","status":"running","historyVersion":"\(dummy)",
    "messages":[],"question":{"runId":"r","prompt":"Continue?"}}}
    """)
  let transport = MockTransport([directory, directory, detail(), directory, question])
  let client = make(transport)
  try await client.pair(Invitation(relay))
  let id = UUID()
  for chatID in ["other", "a"] {
    try await client.refresh(chatID: "a")
    await #expect(throws: ConnectionError.stale) {
      try await client.sendAttachment("", name: "a", data: Data([1]), chatID: chatID, operationID: id)
    }
  }
  #expect(await client.delivery(of: id) == .notSubmitted)
  #expect(await !transport.methods.contains("POST"))
}

@Test func rejectedAttachmentDoesNotFallBackToText() async throws {
  let transport = MockTransport([directory, directory, detail(), .reply(HTTPReply(status: 413))])
  let client = make(transport)
  try await client.pair(Invitation(relay))
  try await client.refresh(chatID: "a")
  let id = UUID()
  await #expect(throws: ConnectionError.http(413)) {
    try await client.sendAttachment("Caption", name: "a", data: Data([1]), chatID: "a", operationID: id)
  }
  #expect(await client.delivery(of: id) == .notSubmitted)
  #expect(await transport.methods == ["GET", "GET", "GET", "POST"])
}

@Test func interruptedAttachmentSurvivesRestartWithoutReplay() async throws {
  let vault = TestVault()
  let transport = MockTransport([
    directory, directory, detail(), .failure(.timedOut), directory, detail(),
  ])
  let client = make(transport, vault)
  try await client.pair(Invitation(relay))
  try await client.refresh(chatID: "a")
  let id = UUID()
  await #expect(throws: ConnectionError.outcomeUnknown) {
    try await client.sendAttachment("", name: "file.bin", data: Data([1]), chatID: "a", operationID: id)
  }
  let resumed = make(transport, vault)
  try await resumed.restore()
  try await resumed.refresh(chatID: "a")
  #expect(await resumed.delivery(of: id) == .uncertain)
  await #expect(throws: ConnectionError.duplicate) {
    try await resumed.sendAttachment("", name: "file.bin", data: Data([1]), chatID: "a", operationID: id)
  }
  #expect(await transport.methods.filter { $0 == "POST" }.count == 1)
}
