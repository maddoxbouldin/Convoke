import Foundation
import ConvokeDomain

/// All in-app browsing is restricted to the one authenticated computer.
/// File URLs and bearer material never go to the system browser.
public struct RemotePagePolicy: Sendable {
    public let origin: URL

    public init(_ invite: DesktopInvite) {
        origin = invite.origin
    }

    private func sameOrigin(_ url: URL) -> Bool {
        url.scheme == "https" && origin.scheme == "https" &&
        url.host == origin.host && url.port == origin.port &&
        url.user == nil && url.password == nil && url.query == nil
    }

    public func permitsPage(_ url: URL) -> Bool {
        sameOrigin(url) && URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath == "/remote/"
    }

    public func permitsDownload(_ url: URL) -> Bool {
        guard sameOrigin(url), url.fragment == nil else { return false }
        let parts = url.path(percentEncoded: true).components(separatedBy: "/")
        return parts.count == 7 && parts.prefix(4).elementsEqual(["", "remote", "api", "chats"])
            && isRemoteID(parts[4]) && parts[5] == "artifacts" && isRemoteID(parts[6])
    }

    public func permitsExternalLink(_ url: URL) -> Bool {
        // Foundation can report /remote/ as /remote. Reserve both forms and all descendants.
        let path = url.path(percentEncoded: false)
        guard path != "/remote", !path.hasPrefix("/remote/") else { return false }
        return (url.scheme == "https" || url.scheme == "http") && url.host != nil &&
        url.host != origin.host && url.user == nil && url.password == nil &&
        !url.absoluteString.lowercased().contains("#key=")
    }
}
