#if os(iOS)
import ActivityKit
extension AgentActivityAttributes: ActivityAttributes {}
#endif

/// The entire extension payload. No identifiers, URLs, messages or action data.
struct AgentActivityAttributes: Codable, Sendable {
    enum Status: String, Codable, Hashable, Sendable {
        case approval, input, working, done
    }

    struct Row: Codable, Hashable, Sendable {
        let title: String?
        let project: String?
        let status: Status
    }

    struct ContentState: Codable, Hashable, Sendable {
        let active: Int
        let attention: Int
        let rows: [Row]
    }
}
