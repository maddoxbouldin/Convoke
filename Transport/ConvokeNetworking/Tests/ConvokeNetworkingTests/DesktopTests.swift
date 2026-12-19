import Foundation
import Testing

@testable import ConvokeNetworking

final class TestVault: CredentialStore, @unchecked Sendable {
  private let lock = NSLock()
  private var bytes: Data?
  func read() -> Data? { lock.withLock { bytes } }
  func save(_ data: Data) { lock.withLock { bytes = data } }
  func clear() { lock.withLock { bytes = nil } }
}

#if os(macOS)
  @Test(.enabled(if: ProcessInfo.processInfo.environment["CONVOKE_DESKTOP_SERVER"] != nil), arguments: [false, true])
  func installedDesktop(workspace: Bool) async throws {
    let process = Process()
    let input = Pipe()
    let output = Pipe()
    process.standardInput = input
    process.standardOutput = output
    process.standardError = FileHandle.nullDevice
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent()
    process.executableURL = URL(
      fileURLWithPath: try #require(ProcessInfo.processInfo.environment["CONVOKE_NODE"]))
    process.arguments = [root.appending(path: "Integration/desktop.cjs").path, workspace ? "workspace" : "chat"]
    try process.run()
    defer {
      try? input.fileHandleForWriting.close()
      if process.isRunning { process.terminate() }
      process.waitUntilExit()
    }
    var buffer = Data()
    for try await byte in output.fileHandleForReading.bytes {
      if byte == 10 { break }
      guard buffer.count < 512 else { throw ConnectionError.invalidInvitation }
      buffer.append(byte)
    }
    let invite = try Invitation(String(decoding: buffer, as: UTF8.self), allowLoopback: true)
    guard invite.origin.host == "127.0.0.1" else { throw ConnectionError.invalidInvitation }
    let client = DesktopClient(credentials: TestVault(), cacheURL: nil)
    let directory = try await client.pair(invite, trustedLAN: true)
    #expect(directory.chats.map(\.id) == ["fixture"])
    if workspace {
      try await workspaceCommands(client, directory: directory)
      try await client.disconnect()
      return
    }
    let first = try await client.refresh(chatID: "fixture", agentID: "worker")
    #expect(first.chat?.agent?.id == "worker")
    #expect(first.chat?.turn?.status == "running")
    #expect(first.chat?.messages?.first?.artifacts?.count == 1)
    let artifact = try #require(first.chat?.messages?.first?.artifacts?.first)
    let bytes = try await client.download(artifact, chatID: "fixture")
    #expect(bytes == Data("synthetic".utf8))
    let next = try await client.refresh(chatID: "fixture")
    #expect(next.chat?.messages?.count == 1)
    let approval = try #require(next.chat?.permissions?.approvals.first)
    try await client.decide(.deny, approval: approval, chatID: "fixture")
    let cleared = try await client.refresh(chatID: "fixture")
    #expect(cleared.chat?.permissions?.approvals.isEmpty == true)
    let question = try #require(cleared.chat?.question)
    try await client.send("Yes", chatID: "fixture", operationID: UUID(), answering: question)
    let final = try await client.refresh(chatID: "fixture")
    #expect(final.chat?.question == nil)
    #expect(final.chat?.messages?.count == 2)
    // The original v1 server lacks inline uploads. Enable only against a reviewed newer handler.
    if ProcessInfo.processInfo.environment["CONVOKE_DESKTOP_ATTACHMENTS"] == "1" {
      let intent = UUID()
      try await client.sendAttachment(
        "", name: "inline.bin", data: Data(repeating: 255, count: 1_048_576),
        chatID: "fixture", operationID: intent)
      #expect(await client.delivery(of: intent) == .acknowledged)
      let uploaded = try await client.refresh(chatID: "fixture")
      #expect(uploaded.chat?.messages?.last?.fileNames == ["inline.bin"])
    }
    try await client.send("Fixture", chatID: "fixture", operationID: UUID())
    let refreshed = try await client.refresh(chatID: "fixture", agentID: "worker")
    #expect(refreshed.chat?.messages?.last?.text == "Fixture")
    try await client.send(
      "Worker fixture", chatID: "fixture", operationID: UUID(), agentID: "worker")
    let worker = try await client.refresh(chatID: "fixture", agentID: "worker")
    #expect(worker.chat?.agent?.messages?.last?.text == "Worker fixture")
    try await client.send("Follow up", chatID: "fixture", operationID: UUID(), steer: true)
    let steered = try await client.refresh(chatID: "fixture")
    #expect(steered.chat?.messages?.last?.followUpMode == "steer")
    try await client.changeQueue(
      .edit("Edited"), chatID: "fixture", messageID: "queued", version: 0)
    let edited = try await client.refresh(chatID: "fixture")
    #expect(edited.chat?.queue?.first?.text == "Edited")
    await #expect(throws: ConnectionError.stale) {
      try await client.changeQueue(.remove, chatID: "fixture", messageID: "queued", version: 0)
    }
    try await client.changeQueue(.remove, chatID: "fixture", messageID: "queued", version: 1)
    let removed = try await client.refresh(chatID: "fixture")
    #expect(removed.chat?.queue?.count == 1)
    try await client.changeQueue(.steer, chatID: "fixture", messageID: "second", version: 0)
    let empty = try await client.refresh(chatID: "fixture")
    #expect(empty.chat?.queue == nil)
    await #expect(throws: ConnectionError.stale) {
      try await client.stop(chatID: "fixture", runID: "wrong")
    }
    try await client.stop(chatID: "fixture", runID: "run1")
    let stopped = try await client.refresh(chatID: "fixture")
    #expect(stopped.chat?.status == "cancelled")
    try await client.disconnect()
  }

  private func workspaceCommands(_ client: DesktopClient, directory: Directory) async throws {
    #expect(directory.projects?.first?.id == "project")
    let choice = DesktopSelection(provider: "codex", model: "fixture-v1", reasoningMode: "low")
    let catalog = try await client.models(chatID: nil)
    #expect(catalog.permits(choice))
    let intent = UUID()
    let created = try await client.create("New", projectID: nil, selection: choice, operationID: intent)
    #expect(created.id == "new-chat")
    #expect(await client.delivery(of: intent) == .acknowledged)
    try await client.refresh()
    try await client.open(chatID: created.id, operationID: UUID())
    try await client.refresh(chatID: "fixture")
    try await client.rename(chatID: "fixture", title: " New title ", operationID: UUID())
    let renamed = try await client.refresh(chatID: "fixture")
    #expect(renamed.chat?.title == "New title")
    await #expect(throws: ConnectionError.forbidden) {
      try await client.changeAccess(chatID: "fixture", runID: "old", accessMode: "auto", operationID: UUID())
    }
    try await client.changeAccess(chatID: "fixture", runID: "run1", accessMode: "auto", operationID: UUID())
    let updated = try await client.refresh(chatID: "fixture")
    #expect(updated.chat?.permissions?.accessMode == "auto")
    try await client.stop(chatID: "fixture", runID: "run1")
    try await client.refresh(chatID: "fixture")
    _ = try await client.models(chatID: "fixture")
    await #expect(throws: ConnectionError.forbidden) {
      try await client.create("New", projectID: nil, selection: choice, operationID: UUID())
    }
    try await client.changeModel(chatID: "fixture", selection: choice, operationID: UUID())
    let changed = try await client.refresh(chatID: "fixture")
    #expect(changed.chat?.model?.reasoning == "Low")
  }
#endif
