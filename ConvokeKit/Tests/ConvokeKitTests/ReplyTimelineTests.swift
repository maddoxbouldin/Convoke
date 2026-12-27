import ConvokeDomain
import ConvokeNetworking
import ConvokeRemote
import Foundation
import Testing

private func timelineDecoder() throws -> DesktopV1 {
    try DesktopV1(index: Data(#"{"mode":"internet","chats":[{"id":"chat","title":"Test","status":"running","updatedAt":"now"}]}"#.utf8))
}

@Test func timelineKeepsPublicStepsInOrderAndCollapsesReceipts() throws {
    let decoder = try timelineDecoder()
    let data = Data("""
    {"chat":{"id":"chat","title":"Test","status":"running","updatedAt":"now","historyVersion":"one",
      "messages":[],"pendingText":"Starting.Finished.","pendingUpdate":"I checked.",
      "turn":{"id":"r","agentId":"lead","status":"running","events":[
        {"type":"text_delta","text":"Start","sectionId":"1"},
        {"type":"usage"},
        {"type":"text_delta","text":"ing.","sectionId":"1"},
        {"type":"command_activity","commandId":"2","status":"started"},
        {"type":"command_activity","commandId":"2","status":"completed","exitCode":0,
         "files":[{"action":"read","path":"test.swift"}]},
        {"type":"reasoning_delta","text":"private"},
        {"type":"assistant_commentary_delta","sectionId":"3","text":"I che"},
        {"type":"assistant_commentary","sectionId":"3","text":"I checked."},
        {"type":"text_delta","text":"Finished.","sectionId":"4"}
      ]}}}
    """.utf8)
    // Exercise the same Codable round trip as DesktopBridge, including the transport fields.
    struct Envelope: Codable { let chat: Chat }
    let wire = try JSONDecoder().decode(Envelope.self, from: data)
    let snapshot = try decoder.decode(JSONEncoder().encode(wire), requestedID: "chat")
    let parts = snapshot.detail.pendingBlocks
    #expect(parts == [
        .text("Starting."),
        .activity([.init("Ran command", symbol: "terminal", details: ["Read test.swift", "Exit code 0"],
                         running: false, failed: false, files: [.init(name: "test.swift", action: "read")],
                         command: .init(.succeeded))]),
        .text("I checked."), .text("Finished.")
    ])
}

@Test func historicalTimelineStaysWithItsAssistantAndSurvivesCachedRefresh() throws {
    let decoder = try timelineDecoder()
    let history = Data("""
    {"chat":{"id":"chat","title":"Test","status":"idle","updatedAt":"now","historyVersion":"two",
     "messages":[{"role":"user","id":"q","runId":"r","text":"Check"},
                 {"role":"assistant","id":"a","runId":"r","text":"Full response"},
                 {"role":"assistant","id":"b","runId":"other","text":"Another reply"}],
     "turns":{"r":{"id":"r","agentId":"lead","status":"completed","events":[
         {"type":"web_search_activity","activityId":"1","status":"completed"},
         {"type":"text_delta","text":"response"}]},
       "other":{"id":"other","agentId":"worker","status":"completed","events":[{"type":"browser_opened"}]}}}}
    """.utf8)
    let snapshot = try decoder.decode(history, requestedID: "chat")
    let messages = snapshot.detail.messages
    #expect(messages[0].blocks.isEmpty)
    #expect(messages[1].blocks.count == 2)
    #expect(messages[1].blocks.last == .text("Full response"))
    #expect(messages[2].blocks.isEmpty)
    let refresh = Data("""
    {"chat":{"id":"chat","title":"Test","status":"running","updatedAt":"later","historyVersion":"two",
      "turn":{"id":"next","agentId":"lead","status":"running","events":[
        {"type":"command_activity","commandId":"1","status":"running"}]}}}
    """.utf8)
    let newer = try decoder.decode(refresh, requestedID: "chat", cached: snapshot)
    #expect(newer.detail.messages == messages)
    #expect(newer.detail.pendingBlocks == [.activity([
        .init("Running command", symbol: "terminal", details: [], running: true, failed: false,
              command: .init(.running))
    ])])
}

@Test func commandReportsUseOnlySharedEventDetailsAndLatestReceipt() throws {
    let decoder = try timelineDecoder()
    let input = Data("""
    {"chat":{"id":"chat","title":"Test","status":"idle","updatedAt":"now","historyVersion":"three",
      "messages":[{"role":"assistant","id":"a","runId":"r","text":"Done","createdAt":"now"}],
      "turns":{"r":{"id":"r","agentId":"lead","status":"completed","events":[
        {"type":"command_activity","commandId":"1","status":"started"},
        {"type":"command_activity","commandId":"1","status":"completed","exitCode":1,
         "at":"1970-01-01T00:00:01Z","updatedAt":"1970-01-01T00:00:02.000Z",
         "title":"ignored","text":"ignored","command":"ignored","output":"ignored"},
        {"type":"command_activity","commandId":"2","status":"running","at":"invalid"},
        {"type":"command_activity","commandId":"3","status":"canceled","at":"1970-01-01T00:00:03Z"},
        {"type":"command_activity","commandId":"4","status":"denied"},
        {"type":"command_activity","commandId":"5","phase":"review","status":"failed"},
        {"type":"workspace_file","path":"Test.swift"}
      ]}}}}
    """.utf8)
    struct Envelope: Codable { let chat: Chat }
    let wire = try JSONDecoder().decode(Envelope.self, from: input)
    let snapshot = try decoder.decode(JSONEncoder().encode(wire), requestedID: "chat")
    guard case let .activity(actions) = snapshot.detail.messages.first?.blocks.first else {
        Issue.record("Expected shared command activity")
        return
    }
    #expect(actions.compactMap(\.command) == [
        CommandReport(.failed, reportedAt: Date(timeIntervalSince1970: 2)),
        CommandReport(.reported),
        CommandReport(.stopped, reportedAt: Date(timeIntervalSince1970: 3)),
        CommandReport(.denied)
    ])
    #expect(actions.first?.details == ["Exit code 1"])
    #expect(actions.last?.command == nil)
}
