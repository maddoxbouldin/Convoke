#if os(iOS)
import Foundation
import WebKit

extension DesktopInvite {
    /// Use WebKit's private, per-session data store. The invitation fragment
    /// is consumed by the desktop client and never sent in the HTTP request.
    @MainActor public func openRemotePage(in webView: WKWebView) throws {
        guard !isLAN, origin.scheme == "https", !webView.configuration.websiteDataStore.isPersistent,
              let page = URL(string: link) else { throw DesktopConnectionError.invalidInvitation }
        webView.load(URLRequest(url: page, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 16))
    }
}
#endif
