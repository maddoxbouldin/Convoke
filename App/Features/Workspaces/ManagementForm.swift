import ConvokeDomain
import SwiftUI

/// Only the visible screen polls. Drain its read before dispatching a user intent.
@MainActor @Observable
final class ManagementMonitor<Value: Sendable> {
    private(set) var value: Value?
    private(set) var failed = false
    private(set) var ready = false
    private(set) var sending = false
    var notice: String?
    @ObservationIgnored private var work: Task<Void, Never>?
    private let client: any DesktopManagement
    private let load: @MainActor () async throws -> Value
    private let onExpired: @MainActor () -> Void
    private let poll: Bool

    init(client: any DesktopManagement, poll: Bool, onExpired: @escaping @MainActor () -> Void,
         load: @escaping @MainActor () async throws -> Value) {
        self.client = client
        self.load = load
        self.onExpired = onExpired
        self.poll = poll
    }

    func pause() {
        work?.cancel()
        ready = false
        if sending { notice = Self.unknown }
        sending = false
    }

    func refresh() {
        guard !sending else { return }
        failed = false
        ready = false
        schedule()
    }

    func submit(_ operation: @escaping @MainActor () async throws -> String,
                accepted: @escaping @MainActor () -> Void = {}) {
        guard ready, !sending, notice == nil else { return }
        ready = false
        sending = true
        schedule {
            do {
                let message = try await operation()
                guard !Task.isCancelled else { return }
                self.notice = message
                accepted()
            } catch {
                guard !Task.isCancelled else { return }
                self.notice = (error as? DesktopActionError) == .rejected
                    ? "Action unavailable. Check the latest desktop state before trying again."
                    : Self.unknown
            }
            self.sending = false
        }
    }

    private static var unknown: String {
        "Couldn’t confirm the result. Check your desktop before sending another request."
    }

    private func schedule(_ action: (@MainActor () async -> Void)? = nil) {
        let previous = work
        previous?.cancel()
        work = Task {
            await previous?.value
            guard !Task.isCancelled else { return }
            await action?()
            while !Task.isCancelled {
                do {
                    let latest = try await load()
                    try Task.checkCancellation()
                    value = latest
                    ready = true
                } catch {
                    guard !Task.isCancelled else { return }
                    ready = false
                    failed = true
                    let caps = await client.capabilities
                    guard !Task.isCancelled else { return }
                    if !caps.supports(.readChat) || !caps.supports(.listChats) { onExpired() }
                    return
                }
                guard poll else { return }
                do { try await Task.sleep(for: .seconds(5)) } catch { return }
            }
        }
    }
}

struct ManagementForm<Value: Sendable, Content: View>: View {
    @Environment(\.scenePhase) private var phase
    @State private var monitor: ManagementMonitor<Value>
    @State private var visible = false
    let content: (Value, ManagementMonitor<Value>) -> Content

    init(client: any DesktopManagement, poll: Bool = true, onExpired: @escaping @MainActor () -> Void,
         load: @escaping @MainActor () async throws -> Value,
         @ViewBuilder content: @escaping (Value, ManagementMonitor<Value>) -> Content) {
        _monitor = State(initialValue: ManagementMonitor(client: client, poll: poll,
                                                         onExpired: onExpired, load: load))
        self.content = content
    }

    var body: some View {
        Group {
            if monitor.failed {
                ContentUnavailableView {
                    Label("Couldn’t refresh", systemImage: "exclamationmark.triangle")
                } description: {
                    Text("Check your connection and desktop sharing.")
                } actions: {
                    Button("Try Again") { monitor.refresh() }
                }
            } else if let value = monitor.value {
                content(value, monitor)
                    .disabled(!monitor.ready)
                    .safeAreaInset(edge: .top, spacing: 0) {
                        if !monitor.ready {
                            HStack(spacing: 8) {
                                ProgressView()
                                Text(monitor.sending ? "Sending…" : "Refreshing…")
                                    .font(.footnote.weight(.medium))
                            }
                            .foregroundStyle(ConvokeStyle.muted)
                            .padding(.vertical, 8)
                            .frame(maxWidth: .infinity)
                            .background(ConvokeStyle.canvas)
                        }
                    }
            } else {
                ProgressView("Loading from desktop…")
                    .foregroundStyle(ConvokeStyle.muted)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ConvokeStyle.canvas.ignoresSafeArea())
        .foregroundStyle(ConvokeStyle.text)
        .tint(ConvokeStyle.accent)
        .toolbarBackground(ConvokeStyle.canvas, for: .navigationBar)
        .alert("Desktop request", isPresented: Binding(
            get: { monitor.notice != nil },
            set: { if !$0 { monitor.notice = nil } }
        )) {
            Button("OK") { monitor.notice = nil }
        } message: {
            Text(verbatim: monitor.notice ?? "")
        }
        .onAppear {
            visible = true
            if phase == .active { monitor.refresh() }
        }
        .onChange(of: phase) { _, state in
            guard visible else { return }
            if state == .active { monitor.refresh() } else { monitor.pause() }
        }
        .onDisappear {
            visible = false
            monitor.pause()
        }
    }
}
