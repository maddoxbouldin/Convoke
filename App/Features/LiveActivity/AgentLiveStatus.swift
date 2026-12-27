@preconcurrency import ActivityKit
import ConvokeDomain
import ConvokeRemote
import Foundation
import Observation

@MainActor @Observable
final class ActivityDelivery {
    static let shared = ActivityDelivery()
    var status = "Waiting for an active chat."
}

/// Fresh foreground data takes precedence over optional desktop updates.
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
    private var bridge: DesktopBridge?
    private var tokenStream: Task<Void, Never>?
    private var registration: Task<Void, Never>?
    private var token: Data?
    private var background = false

    private init() {}

    func configure(session: UUID?, enabled: Bool, showTitles: Bool, remote: DesktopBridge? = nil) {
        let enabled = enabled && Self.isInstalled
        let next = enabled && remote?.allowsLiveUpdates == true ? remote : nil
        if self.session != session || self.enabled != enabled || bridge !== next {
            stopPush()
            bridge = next
            if self.session != session || self.enabled != enabled {
                roster = AgentRoster()
                lastRead = .distantPast
            }
            dismissed = false
            needsCleanup = true
        }
        self.session = session
        self.enabled = enabled
        self.showTitles = showTitles
        schedule()
    }

    func setBackground(_ inactive: Bool) {
        background = inactive
        refreshRegistration()
        // Wait for a fresh directory on return. A suspended phone's local
        // snapshot can be older than the most recent push on the Lock Screen.
    }

    private func stopPush() {
        ActivityDelivery.shared.status = "Waiting for an active chat."
        tokenStream?.cancel()
        registration?.cancel()
        tokenStream = nil
        registration = nil
        if let bridge, token != nil {
            Task { try? await bridge.registerActivity(nil, background: false) }
        }
        token = nil
    }

    private func observeToken(_ activity: Live) {
        ActivityDelivery.shared.status = "Waiting for Apple to issue an activity token. Updates are local until then."
        tokenStream = Task {
            for await data in activity.pushTokenUpdates {
                guard !Task.isCancelled, self.activity?.id == activity.id else { return }
                token = data
                refreshRegistration()
            }
        }
    }

    private func refreshRegistration() {
        registration?.cancel()
        guard let bridge, let token else { return }
        registration = Task { [background] in
            while !Task.isCancelled {
                do {
                    try await bridge.registerActivity(token, background: background)
                    guard !Task.isCancelled else { return }
                    ActivityDelivery.shared.status = "Registered with this computer for background updates."
                } catch {
                    guard !Task.isCancelled else { return }
                    ActivityDelivery.shared.status = "Registration failed. Using local updates and retrying when the app is open."
                }
                if background { return }
                do { try await Task.sleep(for: .seconds(20)) } catch { return }
            }
        }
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
            stopPush()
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
            stopPush()
            dismissed = true
            activity = nil
        } else if activity?.activityState == .ended {
            stopPush()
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
            var pushed: Live?
            if bridge != nil {
                pushed = try? Live.request(attributes: AgentActivityAttributes(), content: content, pushType: .token)
                if pushed == nil {
                    ActivityDelivery.shared.status = "Apple push is unavailable. Updates are local. Check your app signing and Live Activity settings."
                }
            }
            guard let started = pushed ?? (try? Live.request(attributes: AgentActivityAttributes(), content: content, pushType: nil)) else { return }
            activity = started
            if pushed != nil { observeToken(started) }
        }
        published = observed
        lastSnapshot = snapshot
    }
}
