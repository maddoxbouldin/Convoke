/// Local display values for an agent in the iOS app.
public struct AgentSummary: Identifiable, Sendable, Equatable {
    public let id: String
    public let name: String
    public let state: String

    public init(id: String, name: String, state: String) {
        self.id = id
        self.name = name
        self.state = state
    }
}

public protocol AgentDirectory: Sendable {
    func list() async throws -> [AgentSummary]
}
