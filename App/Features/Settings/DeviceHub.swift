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
}

@MainActor @Observable
final class DeviceHub {
    enum Tab: Hashable { case chats, workspace, screens, devices }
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

    // One visible roster, one generation of results. A late network reply must
    // never recreate a row after forgetting a computer or replacing its link.
    func refresh() async {
        let batch = UUID()
        probeID = batch
        let rows: [SavedDesktop]
        do {
            rows = try await library.list()
        } catch {
            guard !Task.isCancelled, batch == probeID else { return }
            loaded = true
            notice = "Unlock your iPhone to access saved computers, then pull down to retry."
            return
        }
        guard !Task.isCancelled, batch == probeID else { return }
        devices = rows
        loaded = true
        let ids = Set(rows.map(\.id))
        status = status.filter { ids.contains($0.key) }
        lastSeen = lastSeen.filter { ids.contains($0.key) }
        let pending = rows.filter { device in
            if case .delayed(let until) = status[device.id], until > .now { return false }
            return status[device.id] != .needsLink
        }
        await withTaskGroup(of: (UUID, DeviceStatus).self) { group in
            var next = pending.makeIterator()
            var finished: (UUID, DeviceStatus)?
            var slots = 4
            repeat {
                if let (id, result) = finished {
                    guard !Task.isCancelled, batch == probeID else { group.cancelAll(); return }
                    status[id] = result
                    if result == .online { lastSeen[id] = .now }
                    slots += 1
                }
                while slots > 0, let device = next.next() {
                    slots -= 1
                    group.addTask { [library] in
                        do {
                            let invite = try await library.invite(for: device.id)
                            try await DesktopBridge.probe(invite)
                            return (device.id, .online)
                        } catch {
                            return (device.id, DeviceStatus.failure(error))
                        }
                    }
                }
                finished = await group.next()
            } while finished != nil
        }
    }

    func open(_ device: SavedDesktop, controls: Bool) async {
        guard !isBusy else { return }
        if case .delayed(let retry) = status[device.id], retry > .now {
            notice = PairingFlow.message(for: DesktopConnectionError.rateLimited(retry), isLAN: false)
            return
        }
        if let session, session.savedID == device.id, session.controls == controls,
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
                               savedID: device.id, remember: false)
        } catch {
            guard valid(attempt) else { return }
            status[device.id] = .failure(error)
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
                          controls: Bool, savedID: UUID?, remember: Bool) async throws {
        let bridge = try await DesktopBridge.connect(invite, trustedLAN: invite.isLAN, enableActions: controls)
        do {
            let granted = await bridge.capabilities.supports(.sendMessage)
            guard valid(attempt) else { throw CancellationError() }
            var deviceID = savedID
            var displayName = name
            if remember {
                // Pairing is now confirmed. Commit to the device-only vault once,
                // and never open a session if we lost the foreground meanwhile.
                saving = true
                let device = try await library.save(invite, name: name, replacing: savedID)
                guard valid(attempt) else { throw CancellationError() }
                deviceID = device.id
                displayName = device.name
                if let index = devices.firstIndex(where: { $0.id == device.id }) {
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
            session = ActiveDesktop(bridge: bridge, invite: invite, savedID: deviceID,
                                    name: displayName.isEmpty ? "This computer" : displayName, controls: granted)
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
        probeID = UUID()
        cancelOpening()
        if let session, session.invite.isLAN {
            disconnect(session)
            notice = "Local access ended. Confirm the desktop link again on this network."
        }
    }
}
