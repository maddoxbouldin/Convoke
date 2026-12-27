import ConvokeDomain
import ConvokeRemote
import Foundation
import Observation

enum DeviceStatus: Equatable {
    case checking, online, offline, needsLink, delayed(Date)

    var label: String {
        switch self {
        case .checking: "Checking…"
        case .online: "Online"
        case .offline: "Offline"
        case .needsLink: "Pair again"
        case .delayed: "Waiting to retry"
        }
    }

    static func failure(_ error: Error) -> DeviceStatus {
        switch error as? DesktopConnectionError {
        case .expired, .forbidden, .stale: .needsLink
        case .rateLimited(let retry): .delayed(retry)
        default: .offline
        }
    }
}

struct ActiveDesktop: Identifiable {
    let id = UUID()
    let bridge: DesktopBridge
    let invite: DesktopInvite
    let savedID: UUID?
    let name: String
    let controls: Bool
    var inboxID: UUID { savedID ?? id }
}

@MainActor @Observable
final class DeviceHub {
    enum Tab: Hashable { case chats, inbox, workspace, screens, devices }
    private(set) var inboxRows: [UUID: [ChatSummary]] = [:]
    private(set) var inboxNotice: String?
    private(set) var hiddenFromInbox = Set((UserDefaults.standard.stringArray(forKey: "desktop.inbox.hidden") ?? []).compactMap(UUID.init(uuidString:)))
    private let library = DesktopLibrary()
    private(set) var devices: [SavedDesktop] = []
    private(set) var status: [UUID: DeviceStatus] = [:]
    private(set) var lastSeen: [UUID: Date] = [:]
    private(set) var session: ActiveDesktop?
    private(set) var loaded = false
    private(set) var opening: UUID?
    private(set) var saving = false
    private(set) var networkRevision = 0
    private var probeID = UUID()
    private var attemptID: UUID?
    var tab = Tab.devices
    var notice: String?
    var isBusy: Bool { attemptID != nil }

    #if DEBUG && targetEnvironment(simulator)
    private var previewing = false
    func preview(_ desktop: ActiveDesktop) {
        previewing = true
        session = desktop
        inboxRows[desktop.id] = desktop.bridge.initialWorkspace.chats
        loaded = true
    }
    #endif

    // One visible roster, one generation of results. A late network reply must
    // never recreate a row after forgetting a computer or replacing its link.
    func refresh(inbox: Bool = false, otherComputers: Bool = false) async {
        #if DEBUG && targetEnvironment(simulator)
        if previewing { return }
        #endif
        let batch = UUID()
        probeID = batch
        let rows: [SavedDesktop]
        do {
            rows = try await library.list()
        } catch {
            guard !Task.isCancelled, batch == probeID else { return }
            inboxRows = inboxRows.filter { $0.key == session?.inboxID }
            loaded = true
            notice = "Unlock your iPhone to access saved computers, then pull down to retry."
            if inbox { inboxNotice = notice }
            return
        }
        guard !Task.isCancelled, batch == probeID else { return }
        devices = rows
        loaded = true
        if inbox { inboxNotice = nil }
        let ids = Set(rows.map(\.id))
        if let session {
            for id in inboxRows.keys where id != session.inboxID && !ids.contains(id) {
                AgentLiveStatus.shared.computer(id, name: "", rows: nil, session: session.id)
            }
        }
        inboxRows = inboxRows.filter { ids.contains($0.key) || $0.key == session?.inboxID }
        status = status.filter { ids.contains($0.key) }
        lastSeen = lastSeen.filter { ids.contains($0.key) }
        let pending = rows.filter { device in
            if inbox || otherComputers {
                if device.id == session?.savedID || hiddenFromInbox.contains(device.id) { return false }
            }
            if case .delayed(let until) = status[device.id], until > .now { return false }
            return status[device.id] != .needsLink
        }
        await withTaskGroup(of: (UUID, DeviceStatus, [ChatSummary]?).self) { group in
            var next = pending.makeIterator()
            var finished: (UUID, DeviceStatus, [ChatSummary]?)?
            var slots = 4
            if inbox, let current = session {
                slots -= 1
                group.addTask {
                    do { return (current.inboxID, .online, try await current.bridge.listChats()) }
                    catch {
                        let canRead = await current.bridge.capabilities.supports(.listChats)
                        return (current.inboxID, canRead ? DeviceStatus.failure(error) : .needsLink, nil)
                    }
                }
            }
            repeat {
                if let (id, result, chats) = finished {
                    guard !Task.isCancelled, batch == probeID else { group.cancelAll(); return }
                    if ids.contains(id) {
                        status[id] = result
                        if result == .online { lastSeen[id] = .now }
                    }
                    if !hiddenFromInbox.contains(id) || session?.inboxID == id {
                        if inboxRows[id] != chats { inboxRows[id] = chats }
                    }
                    if let current = session, current.inboxID == id {
                        if result == .needsLink {
                            disconnect(current, expired: true)
                            group.cancelAll()
                            return
                        }
                        if inbox {
                            inboxNotice = chats == nil ? "Couldn’t refresh this computer. Pull down to retry." : nil
                        }
                        if let chats, !inbox { AgentLiveStatus.shared.directory(chats, session: current.id) }
                    } else if let current = session, !hiddenFromInbox.contains(id),
                              let device = rows.first(where: { $0.id == id }) {
                        AgentLiveStatus.shared.computer(id, name: device.name, rows: chats, session: current.id)
                    }
                    slots += 1
                }
                while slots > 0, let device = next.next() {
                    slots -= 1
                    group.addTask { [library] in
                        do {
                            let invite = try await library.invite(for: device.id)
                            let chats = try await DesktopBridge.probe(invite)
                            return (device.id, .online, chats)
                        } catch {
                            return (device.id, DeviceStatus.failure(error), nil)
                        }
                    }
                }
                finished = await group.next()
            } while finished != nil
        }
    }

    func includeInInbox(_ id: UUID, _ included: Bool) {
        probeID = UUID()
        if included {
            hiddenFromInbox.remove(id)
        } else {
            hiddenFromInbox.insert(id)
            if session?.savedID != id { inboxRows[id] = nil }
            if let session {
                AgentLiveStatus.shared.computer(id, name: "", rows: nil, session: session.id)
            }
        }
        UserDefaults.standard.set(hiddenFromInbox.map(\.uuidString), forKey: "desktop.inbox.hidden")
    }

    func received(_ chats: [ChatSummary], from current: ActiveDesktop) {
        guard current.id == session?.id else { return }
        if inboxRows[current.inboxID] != chats { inboxRows[current.inboxID] = chats }
    }

    func open(_ device: SavedDesktop, controls: Bool, chatID: String? = nil) async {
        guard !isBusy else { return }
        if case .delayed(let retry) = status[device.id], retry > .now {
            notice = PairingFlow.message(for: DesktopConnectionError.rateLimited(retry), isLAN: false)
            return
        }
        if chatID == nil, let session, session.savedID == device.id, session.controls == controls,
           status[device.id] == .online {
            tab = .chats
            return
        }
        let attempt = begin(device.id)
        defer { finish(attempt) }
        do {
            let invite = try await library.invite(for: device.id)
            guard valid(attempt) else { return }
            try await activate(invite, attempt: attempt, name: device.name, controls: controls,
                               savedID: device.id, remember: false, chatID: chatID)
        } catch {
            guard valid(attempt) else { return }
            if error as? ConvokeError == .chatNotFound {
                notice = "This chat is no longer shared. Pull down to refresh."
                inboxRows[device.id]?.removeAll { $0.id == chatID }
                return
            }
            status[device.id] = .failure(error)
            inboxRows[device.id] = nil
            notice = PairingFlow.message(for: error, isLAN: false)
        }
    }

    func pair(_ request: PairingFlow.Attempt, name: String, remember: Bool,
              replacing: UUID?) async throws {
        guard !isBusy else { throw DesktopConnectionError.busy }
        let attempt = begin(replacing)
        defer { finish(attempt) }
        try await activate(request.invite, attempt: attempt, name: name, controls: request.enableActions,
                           savedID: remember ? replacing : nil, remember: remember)
    }

    private func begin(_ device: UUID?) -> UUID {
        let attempt = UUID()
        probeID = UUID()
        attemptID = attempt
        opening = device
        notice = nil
        return attempt
    }

    private func valid(_ attempt: UUID) -> Bool {
        !Task.isCancelled && attemptID == attempt
    }

    private func finish(_ attempt: UUID) {
        if attemptID == attempt { cancelOpening() }
    }

    func cancelOpening() {
        saving = false
        attemptID = nil
        opening = nil
    }

    private func activate(_ invite: DesktopInvite, attempt: UUID, name: String,
                          controls: Bool, savedID: UUID?, remember: Bool, chatID: String? = nil) async throws {
        let bridge = try await DesktopBridge.connect(invite, trustedLAN: invite.isLAN, enableActions: controls)
        do {
            let granted = await bridge.capabilities.supports(.sendMessage)
            guard valid(attempt) else { throw CancellationError() }
            if let chatID, !bridge.initialWorkspace.chats.contains(where: { $0.id == chatID }) {
                throw ConvokeError.chatNotFound
            }
            var deviceID = savedID
            var displayName = name
            if remember {
                // Pairing is now confirmed. Commit to the device-only vault once,
                // and never open a session if we lost the foreground meanwhile.
                saving = true
                let device = try await library.save(invite, name: name, replacing: savedID)
                // A replacement can retain the same saved ID, even if the
                // roster has not loaded or the pairing screen was dismissed.
                OutboxDisk.forget(device.id)
                guard valid(attempt) else { throw CancellationError() }
                deviceID = device.id
                displayName = device.name
                if let index = devices.firstIndex(where: { $0.id == device.id }) {
                    InboxSnoozes.forget(device.id)
                    devices[index] = device
                } else {
                    devices.append(device)
                }
            }
            probeID = UUID()
            if let deviceID {
                status[deviceID] = .online
                lastSeen[deviceID] = .now
            }
            let old = session
            if let id = old?.savedID, hiddenFromInbox.contains(id) { inboxRows[id] = nil }
            if let old, old.savedID == nil {
                InboxSnoozes.forget(old.id)
                inboxRows[old.id] = nil
            }
            if let chatID { LastConversation.save(chatID, for: deviceID) }
            let current = ActiveDesktop(bridge: bridge, invite: invite, savedID: deviceID,
                                    name: displayName.isEmpty ? "This computer" : displayName, controls: granted)
            session = current
            inboxRows[current.inboxID] = bridge.initialWorkspace.chats
            inboxNotice = nil
            tab = .chats
            if let old { Task { try? await old.bridge.disconnect() } }
        } catch {
            try? await bridge.disconnect()
            throw error
        }
    }

    func disconnect(_ current: ActiveDesktop, expired: Bool = false) {
        guard session?.id == current.id else { return }
        cancelOpening()
        probeID = UUID()
        if expired {
            if let id = current.savedID { status[id] = .needsLink }
            notice = "Access ended. Scan the current code on your computer to reconnect."
        }
        inboxRows[current.inboxID] = nil
        if current.savedID == nil { InboxSnoozes.forget(current.id) }
        session = nil
        tab = .devices
        Task { try? await current.bridge.disconnect() }
    }

    func enableRemote(_ current: ActiveDesktop) async {
        guard session?.id == current.id, !isBusy, !current.controls, !current.invite.isLAN else { return }
        let attempt = begin(current.savedID)
        defer { finish(attempt) }
        do {
            try await activate(current.invite, attempt: attempt, name: current.name, controls: true,
                               savedID: current.savedID, remember: false)
        } catch {
            guard valid(attempt) else { return }
            notice = PairingFlow.message(for: error, isLAN: false)
        }
    }

    func rename(_ device: SavedDesktop, to name: String) async {
        do {
            try await library.rename(device.id, name: name)
            await refresh()
        } catch { notice = "Couldn’t save that name. Try again." }
    }

    func forget(_ device: SavedDesktop) async {
        if opening == device.id { cancelOpening() }
        do {
            try await library.forget(device.id)
            OutboxDisk.forget(device.id)
            if let session {
                AgentLiveStatus.shared.computer(device.id, name: "", rows: nil, session: session.id)
            }
            includeInInbox(device.id, true)
            InboxSnoozes.forget(device.id)
            inboxRows[device.id] = nil
            LastConversation.save(nil, for: device.id)
            UserDefaults.standard.removeObject(forKey: "desktop.conversationPins.\(device.id.uuidString)")
            if let current = session, current.savedID == device.id { disconnect(current) }
            probeID = UUID()
            devices.removeAll { $0.id == device.id }
            status[device.id] = nil
            lastSeen[device.id] = nil
        } catch { notice = "Couldn’t remove this device from Keychain." }
    }

    func networkChanged() {
        networkRevision += 1
        inboxRows.removeAll()
        probeID = UUID()
        cancelOpening()
        if let session, session.invite.isLAN {
            disconnect(session)
            notice = "Local access ended. Confirm the desktop link again on this network."
        }
    }
}
