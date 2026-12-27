@preconcurrency import ActivityKit
import ConvokeDomain
import Foundation

/// Foreground reads are the only source of truth. No extra polls or push tokens.
@MainActor
final class AgentLiveStatus {
    static let shared = AgentLiveStatus()
    // Some sideloading tools remove app extensions while re-signing.
    static let isInstalled: Bool = {
        guard let plugins = Bundle.main.builtInPlugInsURL else { return false }
        return FileManager.default.fileExists(atPath: plugins.appendingPathComponent("ConvokeActivity.appex").path)
    }()

    private typealias Live = Activity<AgentActivityAttributes>
    private typealias Snapshot = AgentActivityAttributes.ContentState

    private var session: UUID?
    private var enabled = false
    private var showTitles = false
    private var roster = AgentRoster()
    private var lastRead = Date.distantPast
    private var activity: Live?
    private var lastSnapshot: Snapshot?
    private var published = Date.distantPast
    private var dismissed = false
    private var needsCleanup = true
    private var pending = false
    private var publishing = false

    private init() {}

    func configure(session: UUID?, enabled: Bool, showTitles: Bool) {
        let enabled = enabled && Self.isInstalled
        if self.session != session || self.enabled != enabled {
            roster = AgentRoster()
            lastRead = .distantPast
            dismissed = false
            needsCleanup = true
        }
        self.session = session
        self.enabled = enabled
        self.showTitles = showTitles
        schedule()
    }

    func directory(_ chats: [ChatSummary], session: UUID, at date: Date = .now) {
        guard enabled, self.session == session else { return }
        lastRead = max(lastRead, date)
        roster.replace(chats, now: date)
        schedule()
    }

    func computer(_ id: UUID, name: String, rows: [ChatSummary]?, session: UUID) {
        guard enabled, self.session == session else { return }
        let now = Date.now
        lastRead = now
        roster.updateComputer(id, name: name, rows: rows, at: now)
        schedule()
    }

    func chat(_ detail: ChatDetail, needsApproval: Bool, session: UUID) {
        guard enabled, self.session == session else { return }
        lastRead = .now
        roster.update(detail, needsApproval: needsApproval, now: lastRead)
        schedule()
    }

    // Serialize ActivityKit writes and coalesce a directory + detail from one read.
    private func schedule() {
        pending = true
        guard !publishing else { return }
        publishing = true
        Task {
            while pending {
                pending = false
                if needsCleanup {
                    needsCleanup = false
                    activity = nil
                    lastSnapshot = nil
                    for existing in Live.activities {
                        await existing.end(nil, dismissalPolicy: .immediate)
                    }
                    if pending { continue }
                }
                await publish()
            }
            publishing = false
        }
    }

    private func publish() async {
        guard enabled, session != nil else { return }
        let now = Date.now
        let snapshot = roster.snapshot(showTitles: showTitles, now: now)
        if snapshot.active == 0 || !ActivityAuthorizationInfo().areActivitiesEnabled {
            dismissed = false
            guard let current = activity else { return }
            activity = nil
            lastSnapshot = nil
            if snapshot.active == 0, !snapshot.rows.isEmpty {
                // An ended activity can linger briefly. Remove all names first.
                let done = roster.snapshot(showTitles: false, now: now)
                await current.end(ActivityContent(state: done, staleDate: nil),
                                  dismissalPolicy: .after(now.addingTimeInterval(30)))
            } else {
                await current.end(nil, dismissalPolicy: .immediate)
            }
            return
        }
        if activity?.activityState == .dismissed {
            dismissed = true
            activity = nil
        } else if activity?.activityState == .ended {
            activity = nil
        }
        guard !dismissed else { return }
        let observed = lastRead
        let content = ActivityContent(state: snapshot, staleDate: roster.staleDate(now: now))
        if let activity {
            guard snapshot != lastSnapshot || lastRead.timeIntervalSince(published) >= 30 else { return }
            await activity.update(content)
        } else {
            // ActivityKit can decline a request, including after an app suspension.
            guard let started = try? Live.request(attributes: AgentActivityAttributes(), content: content, pushType: nil)
            else { return }
            activity = started
        }
        published = observed
        lastSnapshot = snapshot
    }
}
