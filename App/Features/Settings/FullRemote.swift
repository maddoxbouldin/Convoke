import SwiftUI
import WebKit
import ConvokeRemote

/// The verified desktop supplies the same client it serves to Mobile Safari.
/// A new pairing always creates a separate WebKit storage and navigation stack.
struct FullRemote: View {
    let session: ActiveDesktop
    let ended: (Bool) -> Void
    @State private var issue = false
    @State private var loading = true
    @State private var retry = 0
    @State private var file: SharedDownload?
    @State private var failedDownload = false
    @State private var external: URL?
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var phase

    var body: some View {
        ZStack {
            ConvokeStyle.canvas.ignoresSafeArea()
            if issue {
                ContentUnavailableView {
                    Label("Remote unavailable", systemImage: "wifi.exclamationmark")
                } description: {
                    Text("Check the connection to your computer. You can retry without sending any messages.")
                } actions: {
                    Button("Retry") { retry += 1; loading = true; issue = false }
                }
                .task(id: phase) {
                    // Retry only the initial page load. Never replay an action.
                    guard phase == .active else { return }
                    do { try await Task.sleep(for: .seconds(12)) } catch { return }
                    guard !Task.isCancelled, issue else { return }
                    retry += 1
                    loading = true
                    issue = false
                }
            } else {
                DesktopPage(session: session, ended: ended, issue: $issue, loading: $loading,
                            file: $file, failedDownload: $failedDownload, external: $external)
                    .id(retry)
                if loading {
                    ConvokeStyle.canvas.overlay {
                        VStack(spacing: 18) {
                            ConvokeMark(size: 40)
                            ProgressView("Opening Remote…")
                        }
                    }
                }
            }
        }
        .sheet(item: $file) { item in
            ExportFile(url: item.url).onDisappear { item.discard() }
        }
        .onDisappear {
            file?.discard()
            file = nil
        }
        .alert("Download unavailable", isPresented: $failedDownload) {
            Button("OK") {}
        } message: { Text("Check that the file is still shared by the computer, then try again.") }
        .confirmationDialog("Open in your browser?", isPresented: Binding(
            get: { external != nil }, set: { if !$0 { external = nil } }
        ), titleVisibility: .visible, presenting: external) { url in
            Button("Open \(url.host ?? "link")") { openURL(url) }
            Button("Cancel", role: .cancel) {}
        }
    }
}

private struct SharedDownload: Identifiable {
    let id = UUID()
    let url: URL
    func discard() { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
}

private struct ExportFile: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }
    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

private struct DesktopPage: UIViewRepresentable {
    let session: ActiveDesktop
    let ended: (Bool) -> Void
    @Binding var issue: Bool
    @Binding var loading: Bool
    @Binding var file: SharedDownload?
    @Binding var failedDownload: Bool
    @Binding var external: URL?

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.allowsInlineMediaPlayback = true
        let scripts = config.userContentController
        scripts.add(context.coordinator, contentWorld: .defaultClient, name: "connection")
        let source = """
        const indicator = document.getElementById("connection");
        if (indicator) {
          const notify = () => {
            const value = indicator.dataset.state;
            if (value === "disconnected" || value === "expired") {
              window.webkit.messageHandlers.connection.postMessage(value);
            }
          };
          new MutationObserver(notify).observe(indicator, {attributes:true, attributeFilter:["data-state"]});
          notify();
        }
        """
        scripts.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentEnd,
                                           forMainFrameOnly: true, in: .defaultClient))
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = context.coordinator
        web.uiDelegate = context.coordinator
        web.isOpaque = false
        web.backgroundColor = .clear
        web.allowsLinkPreview = false
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.scrollView.isScrollEnabled = false
        do {
            guard session.controls else { throw DesktopConnectionError.forbidden }
            try session.invite.openRemotePage(in: web)
        } catch {
            Task { @MainActor in issue = true }
        }
        return web
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    static func dismantleUIView(_ web: WKWebView, coordinator: Coordinator) {
        coordinator.close()
        web.stopLoading()
        web.configuration.userContentController.removeScriptMessageHandler(forName: "connection", contentWorld: .defaultClient)
        web.navigationDelegate = nil
        web.uiDelegate = nil
    }

    @MainActor final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, WKDownloadDelegate {
        private let view: DesktopPage
        private let policy: RemotePagePolicy
        private var closed = false
        private var active: WKDownload?
        private var destination: SharedDownload?

        init(_ view: DesktopPage) {
            self.view = view
            self.policy = RemotePagePolicy(view.session.invite)
        }

        func close() {
            closed = true
            active?.cancel { _ in }
            active = nil
            destination?.discard()
            destination = nil
        }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard !closed, message.frameInfo.isMainFrame, let url = message.frameInfo.request.url,
                  policy.permitsPage(url), let state = message.body as? String,
                  state == "expired" || state == "disconnected" else { return }
            view.ended(state == "expired")
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard !closed, let url = action.request.url else { return .cancel }
            if action.targetFrame?.isMainFrame == true, policy.permitsPage(url),
               action.navigationType == .other || action.navigationType == .reload { return .allow }
            if policy.permitsDownload(url), action.shouldPerformDownload || action.navigationType == .linkActivated {
                guard active == nil, view.file == nil else { return .cancel }
                return .download
            }
            if action.sourceFrame.isMainFrame, action.targetFrame == nil, policy.permitsExternalLink(url) {
                view.external = url
            }
            return .cancel
        }

        func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
            guard !closed, let http = response.response as? HTTPURLResponse, let url = http.url,
                  response.isForMainFrame, policy.permitsPage(url), http.statusCode == 200,
                  http.mimeType == "text/html" else {
                if !closed { view.issue = true }
                return .cancel
            }
            return .allow
        }

        func webView(_ webView: WKWebView, didReceiveServerRedirectForProvisionalNavigation navigation: WKNavigation!) {
            webView.stopLoading()
            if !closed { view.issue = true }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            if !closed { view.loading = false }
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            if !closed && (error as? URLError)?.code != .cancelled { view.issue = true }
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            if !closed && (error as? URLError)?.code != .cancelled { view.issue = true }
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            if !closed { view.issue = true }
        }

        func webView(_ webView: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin,
                     initiatedBy frame: WKFrameInfo, type: WKMediaCaptureType) async -> WKPermissionDecision {
            guard !closed, type == .microphone, frame.isMainFrame, let url = frame.request.url,
                  policy.permitsPage(url), origin.protocol == "https", origin.host == policy.origin.host,
                  origin.port == (policy.origin.port ?? 443) || (policy.origin.port == nil && origin.port == 0)
            else { return .deny }
            return .prompt
        }

        func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
            guard !closed, active == nil else { download.cancel { _ in }; return }
            active = download
            download.delegate = self
        }

        func download(_ download: WKDownload, decidedPolicyForHTTPRedirection response: HTTPURLResponse,
                      newRequest request: URLRequest) async -> WKDownload.RedirectPolicy { .cancel }

        func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                      suggestedFilename: String) async -> URL? {
            guard !closed, active === download, let http = response as? HTTPURLResponse,
                  http.statusCode == 200, let url = response.url, policy.permitsDownload(url)
            else { fail(download); return nil }
            let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
            let leaf = (suggestedFilename as NSString).lastPathComponent
            let safeName = leaf.isEmpty || leaf.hasPrefix(".") || leaf.contains("/") || leaf.contains("\\") ? "Download" : leaf
            do {
                try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false,
                                                        attributes: [.protectionKey: FileProtectionType.complete])
                let item = SharedDownload(url: folder.appendingPathComponent(safeName))
                destination = item
                return item.url
            } catch { fail(download); return nil }
        }

        func downloadDidFinish(_ download: WKDownload) {
            guard !closed, active === download, let destination else { return }
            active = nil
            self.destination = nil
            view.file = destination
        }

        private func fail(_ download: WKDownload) {
            guard !closed, active === download else { return }
            destination?.discard()
            destination = nil
            active = nil
            view.failedDownload = true
        }

        func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
            fail(download)
        }
    }
}
