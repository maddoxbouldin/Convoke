import ConvokeRemote
import Foundation

// Run with Tests/Pairing/check.sh. Synthetic inputs only, no camera or network calls.
@main
enum PairingFlowTests {
    static func main() {
        let origin = "https://test-pairing.trycloudflare.com"
        let key = String(repeating: "X", count: 43)
        let link = origin + "/remote/#key=" + key
        let lan = "http://192.168.1.2:54000/remote/#key=" + key
        let tail = "https://mac.tail123.ts.net:8443/remote/#key=" + key
        guard let saved = try? DesktopInvite(tail), saved.isPrivateNetwork else { fatalError("Tailscale rejected") }
        precondition(PairingFlow(restoring: saved).attempt?.enableActions == false)
        for invalid in ["http://mac.tail123.ts.net:8443", "https://mac.tail123.ts.net:1234", "https://mac.tail123.ts.net.fake:8443"] {
            precondition((try? DesktopInvite(invalid + "/remote/#key=" + key)) == nil)
        }
        var flow = PairingFlow()

        for bad in [
            "", "invalid", origin, String(link.dropLast()), link + "&key=" + key, link + "&chat=../",
            link.replacingOccurrences(of: ".com", with: ".com.invalid"),
            link.replacingOccurrences(of: "#key=", with: "?key="),
            lan.replacingOccurrences(of: "192.168.1.2", with: "8.8.8.8")
        ] {
            flow.review(bad)
            flow.confirm(trustedLAN: false)
            precondition(flow.invite == nil && flow.attempt == nil && flow.failure != nil)
            precondition(flow.failure?.contains(key) == false)
        }

        flow.review("  " + link + "&chat=some-chat\n")
        precondition(flow.invite?.origin.absoluteString == origin && flow.failure == nil)
        precondition(!flow.requestActions && flow.attempt == nil)
        flow.confirm(trustedLAN: false)
        precondition(flow.attempt?.enableActions == false)

        flow.review(link)
        flow.requestActions = true
        flow.confirm(trustedLAN: false)
        guard let first = flow.attempt else { fatalError("Expected confirmed HTTPS attempt") }
        precondition(flow.canRequestActions && first.enableActions)
        flow.confirm(trustedLAN: false)
        precondition(flow.attempt?.id == first.id)

        flow.review(lan)
        precondition(!flow.canRequestActions && !flow.requestActions && flow.attempt == nil)
        flow.requestActions = true
        flow.confirm(trustedLAN: false)
        precondition(flow.attempt == nil)
        flow.confirm(trustedLAN: true)
        guard let trusted = flow.attempt else { fatalError("Expected trusted LAN attempt") }
        precondition(!trusted.enableActions)
        flow.failed(DesktopConnectionError.expired, id: first.id)
        precondition(flow.attempt?.id == trusted.id && flow.failure == nil)

        for error in [DesktopConnectionError.expired, .forbidden] {
            flow.review(link)
            flow.requestActions = true
            flow.confirm(trustedLAN: false)
            guard let attempt = flow.attempt else { fatalError("Expected attempt before denial") }
            flow.failed(error, id: attempt.id)
            precondition(flow.failure?.contains("scan a new code") == true)
            precondition(flow.invite == nil && flow.attempt == nil && !flow.requestActions)
        }

        flow.review(link)
        flow = PairingFlow()
        flow.confirm(trustedLAN: false)
        precondition(flow.invite == nil && flow.attempt == nil && flow.failure == nil)
        precondition(PairingFlow.message(for: DesktopConnectionError.relayUnavailable, isLAN: false)
            .contains("pair again"))
        precondition(PairingFlow.message(for: DesktopConnectionError.offline, isLAN: true)
            .contains("Local Network"))
        print("Pairing validation, consent, cancellation, expiry and recovery passed")
    }
}
