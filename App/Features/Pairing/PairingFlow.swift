import ConvokeRemote
import Foundation

/// Keep the invitation in memory just through review. Each confirmation is single-use.
struct PairingFlow {
    init() {}
    init(restoring saved: DesktopInvite) {
        guard saved.isPrivateNetwork else { return }
        invite = saved
        confirm(trustedLAN: false)
    }
    struct Attempt: Identifiable {
        let id = UUID()
        let invite: DesktopInvite
        let enableActions: Bool
    }

    private(set) var invite: DesktopInvite?
    private(set) var attempt: Attempt?
    private(set) var failure: String?
    var requestActions = false

    var canRequestActions: Bool {
        invite?.isLAN == false
    }

    mutating func review(_ input: String) {
        self = PairingFlow()
        do {
            invite = try DesktopInvite(input.trimmingCharacters(in: .whitespacesAndNewlines))
        } catch {
            failure = "Paste the complete sharing link from Convoke Desktop."
        }
    }

    mutating func confirm(trustedLAN: Bool) {
        guard let invite, invite.isLAN == trustedLAN, attempt == nil else { return }
        attempt = Attempt(invite: invite, enableActions: canRequestActions && requestActions)
    }

    mutating func failed(_ error: Error, id: UUID) {
        guard let attempt, attempt.id == id else { return }
        let message = Self.message(for: error, isLAN: attempt.invite.isLAN)
        self = PairingFlow()
        failure = message
    }

    static func message(for error: Error, isLAN: Bool) -> String {
        switch error as? DesktopConnectionError {
        case .expired, .forbidden, .disconnected:
            return "This link expired or access was revoked. Turn on phone access and scan a new code."
        case .relayUnavailable:
            return "Can’t reach the desktop. Check your network and phone access on your desktop. If the link changed, pair again."
        case .untrustedNetwork:
            return "The network changed. Check that you trust this network and pair again."
        case .rateLimited(let until):
            return "Too many requests. Try again after \(until.formatted(date: .omitted, time: .standard))."
        case .busy:
            return "Another desktop request is in progress. Try again in a moment."
        case .http(503):
            return "Phone access is starting. Wait for the desktop QR code and try again."
        default:
            return isLAN
                ? "Check Local Network access for Convoke in Settings and join the same trusted network as your desktop."
                : "Check your internet connection and phone access on the desktop, then try again with the current link."
        }
    }
}
