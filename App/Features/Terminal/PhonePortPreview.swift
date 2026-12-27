import ConvokeRemote
import SwiftUI
@preconcurrency import WebKit

struct PhonePortPreview: View {
    let bridge: DesktopBridge
    let chatID: String
    let id: String
    let port: Int
    @Environment(\.dismiss) private var dismiss
    @State private var failure = false
    @State private var loading = true
    @State private var revision = 0

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if loading { ProgressView().padding(8) }
                if failure {
                    ContentUnavailableView("Couldn’t open preview", systemImage: "globe",
                        description: Text("Check the shared HTTP port on your computer. This preview supports local pages and assets up to 2 MB each."))
                } else {
                    DevelopmentPage(bridge: bridge, chatID: chatID, terminalID: id, port: port,
                                    loading: $loading, failure: $failure)
                        .id(revision)
                }
                Text("Read-only HTTP preview · Local links only")
                    .font(.caption).foregroundStyle(.secondary).padding(8)
            }
            .navigationTitle("localhost:\(port.formatted(.number.grouping(.never)))")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button {
                        revision += 1
                        failure = false
                        loading = true
                    } label: { Image(systemName: "arrow.clockwise") }
                    .accessibilityLabel("Reload preview")
                }
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
        .privacySensitive()
    }
}

private struct DevelopmentPage: UIViewRepresentable {
    let bridge: DesktopBridge
    let chatID: String
    let terminalID: String
    let port: Int
    @Binding var loading: Bool
    @Binding var failure: Bool

    func makeCoordinator() -> Handler { Handler(self) }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.setURLSchemeHandler(context.coordinator, forURLScheme: Handler.scheme)
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        view.allowsBackForwardNavigationGestures = true
        context.coordinator.start(view)
        return view
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    static func dismantleUIView(_ view: WKWebView, coordinator: Handler) {
        coordinator.cancel()
        view.navigationDelegate = nil
        view.stopLoading()
    }

    @MainActor final class Handler: NSObject, WKURLSchemeHandler, WKNavigationDelegate {
        static let scheme = "convoke-preview"
        private let view: DevelopmentPage
        private var closed = false
        private var jobs: [ObjectIdentifier: Task<Void, Never>] = [:]
        private var running = 0

        private struct Resource: Encodable, Sendable {
            let id: String
            let port: Int
            let path: String
        }
        private struct Asset: Decodable, Sendable {
            let mime: String
            let data: Data
        }

        init(_ view: DevelopmentPage) { self.view = view }

        func start(_ browser: WKWebView) {
            // Block all direct network traffic, including subresources. The
            // custom handler below is the sole route back to the computer.
            let rules = """
            [{"trigger":{"url-filter":".*"},"action":{"type":"block"}},
             {"trigger":{"url-filter":"^convoke-preview://site/"},"action":{"type":"ignore-previous-rules"}}]
            """
            WKContentRuleListStore.default().compileContentRuleList(
                forIdentifier: "ConvokePreviewV1", encodedContentRuleList: rules
            ) { [weak self, weak browser] list, _ in
                guard let self, !self.closed, let browser else { return }
                guard let list, let url = URL(string: "\(Self.scheme)://site/") else {
                    self.fail()
                    return
                }
                browser.configuration.userContentController.add(list)
                browser.load(URLRequest(url: url))
            }
        }

        private func resource(_ request: URLRequest) -> Resource? {
            guard !closed, request.httpMethod == "GET", let url = request.url,
                  let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
                  parts.scheme == Self.scheme, parts.host == "site", parts.port == nil,
                  parts.user == nil, parts.password == nil else { return nil }
            let path = (parts.percentEncodedPath.isEmpty ? "/" : parts.percentEncodedPath)
                + (parts.percentEncodedQuery.map { "?" + $0 } ?? "")
            guard path.utf8.count <= 4096 else { return nil }
            return Resource(id: view.terminalID, port: view.port, path: path)
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard action.targetFrame?.isMainFrame == true, !action.shouldPerformDownload,
                  resource(action.request) != nil else { return .cancel }
            return .allow
        }

        func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
            let key = ObjectIdentifier(task)
            guard let url = task.request.url, let request = resource(task.request), jobs.count < 256 else {
                task.didFailWithError(URLError(.unsupportedURL))
                return
            }
            jobs[key] = Task { [weak self] in
                guard let self else { return }
                defer { self.jobs[key] = nil }
                while self.running >= 4 {
                    do { try await Task.sleep(for: .milliseconds(50)) } catch { return }
                }
                guard !Task.isCancelled, !self.closed else { return }
                self.running += 1
                defer { self.running -= 1 }
                do {
                    let asset: Asset = try await self.view.bridge.workbench(
                        "terminal", action: "preview", chatID: self.view.chatID, input: request)
                    guard !Task.isCancelled, !self.closed else { return }
                    let policy = "default-src 'none'; script-src convoke-preview: 'unsafe-inline'; " +
                        "style-src convoke-preview: 'unsafe-inline'; img-src convoke-preview: data:; " +
                        "font-src convoke-preview: data:; connect-src convoke-preview:; " +
                        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
                    guard let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1",
                        headerFields: ["Content-Type": asset.mime, "Content-Security-Policy": policy,
                                       "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*",
                                       "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff"])
                    else { throw URLError(.badServerResponse) }
                    task.didReceive(response)
                    if !Task.isCancelled { task.didReceive(asset.data) }
                    if !Task.isCancelled { task.didFinish() }
                } catch {
                    if !Task.isCancelled, !self.closed { task.didFailWithError(URLError(.cannotLoadFromNetwork)) }
                }
            }
        }

        func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {
            jobs.removeValue(forKey: ObjectIdentifier(task))?.cancel()
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            if !closed { view.loading = false }
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            if (error as? URLError)?.code != .cancelled { fail() }
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            if (error as? URLError)?.code != .cancelled { fail() }
        }

        private func fail() {
            if !closed { view.loading = false; view.failure = true }
        }

        func cancel() {
            closed = true
            for job in jobs.values { job.cancel() }
            jobs.removeAll()
        }
    }
}
