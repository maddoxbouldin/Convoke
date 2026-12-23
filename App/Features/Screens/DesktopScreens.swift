import ConvokeRemote
import ImageIO
import SwiftUI
import UniformTypeIdentifiers

@MainActor
struct DesktopScreens: View {
    let bridge: DesktopBridge
    let networkRevision: Int
    let onExpired: @MainActor () -> Void

    @Environment(\.scenePhase) private var phase
    @State private var monitors: [DesktopDisplay] = []
    @State private var selectedID: String?
    @State private var needsSelection = false
    @State private var attempt = UUID()
    @State private var frame: (image: CGImage, key: RequestKey)?
    @State private var status: Status = .loading

    private struct RequestKey: Equatable {
        let attempt: UUID
        let networkRevision: Int
    }

    private enum Status {
        case loading, connecting
        case failed(LocalizedStringKey, String, retry: Bool = true)
    }

    private var requestKey: RequestKey? {
        phase == .active ? RequestKey(attempt: attempt, networkRevision: networkRevision) : nil
    }

    var body: some View {
        let key = requestKey
        VStack(spacing: 0) {
            monitorMenu
            ZStack {
                Color.black
                if let frame, frame.key == key {
                    ScreenFrameView(image: frame.image)
                        .accessibilityLabel(monitors.first { $0.id == selectedID }?.label ?? "Live monitor")
                        .privacySensitive()
                } else if key != nil {
                    ViewThatFits(in: .vertical) {
                        statusContent
                        ScrollView { statusContent }
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .ignoresSafeArea(.container, edges: .horizontal)
        }
        .task(id: key) {
            guard let key else { return }
            await connect(key)
        }
        .onChange(of: phase) { _, phase in
            if phase != .active {
                frame = nil
                // Keep an old task from repopulating the view after a quick foreground return.
                attempt = UUID()
            }
        }
        .onDisappear { frame = nil }
    }

    private var monitorMenu: some View {
        let selection = Binding(get: { selectedID }, set: { id in
            guard selectedID != id else { return }
            selectedID = id
            needsSelection = false
            retry()
        })
        let label = monitors.first { $0.id == selectedID }?.label
        return Menu {
            Picker("Monitor", selection: selection) {
                ForEach(monitors) { monitor in
                    Text(verbatim: monitor.label)
                        .tag(Optional(monitor.id))
                }
            }
            .pickerStyle(.inline)
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "display")
                if let label { Text(verbatim: label).lineLimit(1) }
                else { Text("Monitors") }
                Image(systemName: "chevron.up.chevron.down")
                    .font(.caption.weight(.semibold))
            }
            .font(.subheadline.weight(.semibold))
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
            .background(ConvokeStyle.panel, in: Capsule())
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(ConvokeStyle.text)
        .disabled(monitors.isEmpty)
        .accessibilityLabel("Choose monitor")
        .accessibilityValue(Text(verbatim: label ?? ""))
        .padding(.horizontal, 16)
        .frame(maxWidth: .infinity)
        .background(ConvokeStyle.canvas)
    }

    @ViewBuilder private var statusContent: some View {
        VStack(spacing: 10) {
            switch status {
            case .loading:
                ProgressView("Finding monitors…").tint(.white)
            case .connecting:
                ProgressView("Starting live view…").tint(.white)
            case .failed(let title, let message, let canRetry):
                Text(title)
                    .font(.headline)
                    .accessibilityAddTraits(.isHeader)
                Text(verbatim: message)
                    .font(.subheadline)
                    .foregroundStyle(.white.opacity(0.72))
                if canRetry {
                    Button("Try Again", action: retry)
                        .buttonStyle(.bordered)
                        .tint(.white)
                }
            }
        }
        .foregroundStyle(.white)
        .multilineTextAlignment(.center)
        .padding(16)
        .frame(maxWidth: 360)
        .frame(maxWidth: .infinity)
    }

    private func retry() {
        frame = nil
        status = .loading
        attempt = UUID()
    }

    private func connect(_ key: RequestKey) async {
        guard current(key) else { return }
        frame = nil
        status = .loading
        do {
            let available = try await bridge.screens()
            guard current(key) else { return }
            monitors = available
            guard let primary = available.first(where: \.primary) ?? available.first else {
                status = .failed("No monitors found", "Check the displays connected to your computer, then try again.")
                return
            }
            let selected = available.first { $0.id == selectedID }
            guard !needsSelection, selectedID == nil || selected != nil else {
                selectedID = nil
                needsSelection = true
                status = .failed("Monitor changed", "Choose a monitor to continue.", retry: false)
                return
            }
            let monitor = selected ?? primary
            selectedID = monitor.id
            status = .connecting
            try await bridge.watchScreen(monitor.id) { jpeg in
                try Task.checkCancellation()
                let image = try Self.decode(jpeg)
                try await accept(image, key: key)
            }
        } catch {
            guard current(key), !(error is CancellationError) else { return }
            frame = nil
            if (error as? DesktopConnectionError) == .expired {
                onExpired()
            } else {
                showError(error)
            }
        }
    }

    private func current(_ key: RequestKey) -> Bool {
        !Task.isCancelled && requestKey == key
    }

    private func accept(_ image: CGImage, key: RequestKey) throws {
        guard current(key) else { throw CancellationError() }
        frame = (image, key)
    }

    private func showError(_ error: Error) {
        switch error as? DesktopScreenError {
        case .requiresHTTPS:
            status = .failed("Secure connection required", "Pair with the HTTPS link shown on your computer.", retry: false)
        case .requiresWorkspace:
            status = .failed("Workspace access required", "Share the workspace from your computer and pair with its current link.", retry: false)
        case .disabled:
            monitors = []
            status = .failed("Screen streaming is off", "On your computer, turn on Screen streaming in Convoke Settings under Remote Control.")
        case .unavailable:
            status = .failed("Screens unavailable", "Update Convoke on your computer and check that your workspace is shared.")
        case .displayChanged:
            selectedID = nil
            monitors = []
            needsSelection = true
            retry()
        case .captureUnavailable:
            status = .failed("Couldn’t capture the monitor", "Wake and unlock your computer, then check Convoke’s screen recording permission, if required.")
        case .ended:
            status = .failed("Live view ended", "Check that your computer is awake and Screen streaming is on, then try again.")
        case .invalidFrame:
            status = .failed("Couldn’t display the stream", "Try again to reconnect to your monitor.")
        default:
            status = .failed("Couldn’t connect to Screens", PairingFlow.message(for: error, isLAN: false))
        }
    }

    nonisolated private static func decode(_ jpeg: Data) throws -> CGImage {
        guard let source = CGImageSourceCreateWithData(jpeg as CFData, nil),
              let type = CGImageSourceGetType(source), type as String == UTType.jpeg.identifier,
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int,
              (1...8192).contains(width), (1...8192).contains(height), width * height <= 16_777_216,
              let image = CGImageSourceCreateImageAtIndex(source, 0,
                  [kCGImageSourceShouldCacheImmediately: true] as CFDictionary)
        else { throw DesktopScreenError.invalidFrame }
        return image
    }
}
