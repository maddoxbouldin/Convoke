import ConvokeDomain
import Foundation

@main
struct AgentRosterTests {
    static func main() throws {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        var roster = AgentRoster()
        let project = DesktopProject(id: "app", name: "Sample project")
        func chat(_ id: String, _ status: String = "running") -> ChatSummary {
            ChatSummary(id: id, title: "Synthetic \(id)", status: status, updatedAt: "", project: project)
        }

        roster.replace([chat("old", "completed"), chat("idle", "idle")], now: now)
        precondition(roster.snapshot(showTitles: true, now: now).rows.isEmpty)

        let approval = chat("review")
        let question = chat("answer", "waiting_for_input")
        let worker = try JSONDecoder().decode(ChatSummary.self, from: Data(
            #"{"id":"worker","title":"Worker","status":"completed","updatedAt":"","sidebarStatus":"running"}"#.utf8
        ))
        roster.replace([chat("1"), question, worker, approval, chat("2"), chat("1")], now: now)
        roster.update(ChatDetail(summary: approval, messages: []), needsApproval: true, now: now)
        let masked = roster.snapshot(showTitles: false, now: now)
        precondition(masked.active == 5 && masked.attention == 2)
        precondition(masked.rows.map(\.status) == [.input, .approval, .working, .working])
        precondition(masked.rows.allSatisfy { $0.title == nil && $0.project == nil })
        let named = roster.snapshot(showTitles: true, now: now)
        precondition(named.rows.first?.title == "Synthetic answer")
        precondition(named.rows.first?.project == "Sample project")

        roster.replace([chat("1", "completed"), approval], now: now)
        let finished = roster.snapshot(showTitles: true, now: now)
        precondition(finished.active == 1 && finished.attention == 0)
        precondition(finished.rows.map(\.status) == [.working, .done])
        precondition(roster.snapshot(showTitles: true, now: now.addingTimeInterval(61)).rows.isEmpty)

        let laptop = UUID()
        roster.updateComputer(laptop, name: "Laptop", rows: [question, approval], at: now.addingTimeInterval(30))
        let combined = roster.snapshot(showTitles: true, now: now.addingTimeInterval(31))
        precondition(combined.active == 3 && combined.attention == 1)
        precondition(combined.rows.first?.project == "Laptop")
        precondition(roster.staleDate(now: now.addingTimeInterval(31)) == now.addingTimeInterval(60))
        precondition(roster.snapshot(showTitles: false, now: now.addingTimeInterval(61)).active == 2)
        roster.updateComputer(laptop, name: "", rows: nil, at: now.addingTimeInterval(62))
        precondition(roster.snapshot(showTitles: true, now: now.addingTimeInterval(62)).rows.isEmpty)

        let longTitle = String(repeating: "🌐", count: 500)
        roster.replace((1...4).map { chat("\($0)\(longTitle)") }, now: now)
        let bounded = try JSONEncoder().encode(roster.snapshot(showTitles: true, now: now))
        precondition(bounded.count < 4000)
        roster.replace([chat("https://example.invalid")], now: now)
        precondition(roster.snapshot(showTitles: true, now: now).rows.first?.title == nil)
        print("Live Activity roster checks passed")
    }
}
