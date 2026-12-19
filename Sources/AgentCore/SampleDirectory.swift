/// Fixed, synthetic examples for local development and previews.
public struct SampleDirectory: AgentDirectory {
    public init() {}

    public func list() async throws -> [AgentSummary] {
        [
            AgentSummary(id: "sample-planner", name: "Sample Planner", state: "Working"),
            AgentSummary(id: "sample-reviewer", name: "Sample Reviewer", state: "Waiting"),
            AgentSummary(id: "sample-writer", name: "Sample Writer", state: "Idle")
        ]
    }
}
