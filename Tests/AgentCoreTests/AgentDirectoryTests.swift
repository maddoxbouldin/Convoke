import AgentCore
import Testing

@Test func sampleDirectoryReturnsSyntheticRows() async throws {
    let directory: any AgentDirectory = SampleDirectory()
    let rows = try await directory.list()

    #expect(rows == [
        AgentSummary(id: "sample-planner", name: "Sample Planner", state: "Working"),
        AgentSummary(id: "sample-reviewer", name: "Sample Reviewer", state: "Waiting"),
        AgentSummary(id: "sample-writer", name: "Sample Writer", state: "Idle")
    ])
}

@Test func sampleIdentitiesAreUniqueAndStableAcrossRefreshes() async throws {
    let directory: any AgentDirectory = SampleDirectory()
    let initial = try await directory.list()
    let refreshed = try await directory.list()

    let ids = initial.map(\.id)
    #expect(Set(ids).count == initial.count)
    #expect(refreshed == initial)
}

@Test func stateChangesPreserveIdentityButChangeTheSummary() {
    let initial = AgentSummary(id: "sample", name: "Sample", state: "Idle")
    let updated = AgentSummary(id: initial.id, name: initial.name, state: "Working")

    #expect(initial.id == updated.id)
    #expect(initial.state != updated.state)
    #expect(initial != updated)
}
