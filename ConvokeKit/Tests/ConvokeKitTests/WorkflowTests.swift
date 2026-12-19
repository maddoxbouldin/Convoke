import ConvokeDomain
import ConvokeMocks
import Testing

@Test(arguments: [Decision.allow, .deny])
func previewDecisionRequiresExactChatAndContents(_ decision: Decision) async throws {
    let service: any ApprovalService = MockConvokeClient()
    let pending = try await service.pending(chatID: "welcome")
    let shown = try #require(pending.first)
    let changed = Approval(id: shown.id, title: shown.title, agent: shown.agent,
                           details: "Different sample action", justification: shown.justification)

    await #expect(throws: ConvokeError.staleApproval) {
        try await service.decide(decision, approval: shown, chatID: "notes")
    }
    await #expect(throws: ConvokeError.staleApproval) {
        try await service.decide(decision, approval: changed, chatID: "welcome")
    }
    #expect(try await service.pending(chatID: "welcome") == [shown])
    try await service.decide(decision, approval: shown, chatID: "welcome")
    #expect(try await service.pending(chatID: "welcome").isEmpty)
}

@Test func stoppingInvalidatesPendingDecisions() async throws {
    let client = MockConvokeClient()
    let running = try await client.chat(id: "welcome")
    let run = try #require(running.stopRunId)
    let pending = try await client.pending(chatID: running.summary.id)
    let shown = try #require(pending.first)
    try await client.stop(chatID: running.summary.id, runID: run)
    #expect(try await client.pending(chatID: running.summary.id).isEmpty)
    #expect(try await client.chat(id: running.summary.id).agents.isEmpty)
    await #expect(throws: ConvokeError.staleApproval) {
        try await client.decide(.allow, approval: shown, chatID: running.summary.id)
    }
}

@Test func selectionScopesWorkersAndSendPermission() async throws {
    let client: any ConvokeClient = MockConvokeClient()
    let chats = try await client.listChats()
    let selected = try #require(chats.first { $0.status == "running" })
    let active = try await client.chat(id: selected.id)
    #expect(active.canSend)
    #expect(!active.agents.isEmpty)
    let ids = active.agents.map(\.id)
    #expect(Set(ids).count == ids.count)

    let other = try #require(chats.first { $0.id != selected.id })
    let idle = try await client.chat(id: other.id)
    #expect(idle.agents.isEmpty)
    #expect(idle.canSend)
    #expect(try await client.chat(id: selected.id).agents == active.agents)

    let readOnly = MockConvokeClient(capabilities: .init(version: 1, advertised: ["readChat"]))
    let restricted = try await readOnly.chat(id: selected.id)
    #expect(!restricted.canSend)
    #expect(!restricted.canStop)
    await #expect(throws: ConvokeError.unsupported(.sendMessage)) {
        try await readOnly.send("Draft", chatID: selected.id)
    }
}
