import ConvokeDomain
import ConvokeRemote
import ImageIO
import SwiftUI
import UniformTypeIdentifiers

extension ChatArtifact {
    var isPreviewImage: Bool {
        guard let filename = exportFilename else { return false }
        return kind == "image" || (kind == "file" && ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "avif"]
            .contains((filename as NSString).pathExtension.lowercased()))
    }
}

struct ChatImage {
    let image: CGImage
    let type: String

    nonisolated static func decode(_ data: Data, pixels: Int) async throws -> ChatImage {
        try Task.checkCancellation()
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: pixels
        ]
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let identifier = CGImageSourceGetType(source),
              let type = UTType(identifier as String), type.conforms(to: .image),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
        else { throw DesktopConnectionError.invalidResponse }
        return ChatImage(image: image, type: type.identifier)
    }
}

// Scoped to the open conversation. Keep a few originals for viewing and sharing,
// without retaining an unbounded gallery of full-resolution images in the rows.
@MainActor final class ChatImageStore {
    private let originals = NSCache<NSString, NSData>()

    init() {
        originals.totalCostLimit = 24 * 1024 * 1024
        originals.countLimit = 12
    }

    func clear() { originals.removeAllObjects() }

    func bytes(_ item: ChatArtifact, bridge: DesktopBridge, chatID: String, messageID: String?) async throws -> Data {
        let key = item.id as NSString
        if let data = originals.object(forKey: key) { return data as Data }
        let data = try await bridge.preview(item, chatID: chatID, messageID: messageID)
        try Task.checkCancellation()
        originals.setObject(data as NSData, forKey: key, cost: data.count)
        return data
    }
}

struct ChatImagePreview<Fallback: View>: View {
    let store: ChatImageStore
    let bridge: DesktopBridge
    let chatID: String
    let messageID: String?
    let item: ChatArtifact
    @ViewBuilder let fallback: () -> Fallback
    @State private var thumbnail: ChatImage?
    @State private var viewing = false
    @State private var retry = 0
    @State private var failed = false
    @Environment(\.scenePhase) private var phase

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let thumbnail {
                Button { viewing = true } label: {
                    Image(decorative: thumbnail.image, scale: 1)
                        .resizable().scaledToFit()
                        .frame(maxWidth: 310, maxHeight: 196)
                        .background(ConvokeStyle.panel)
                        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Open image \(item.name)")
                .sheet(isPresented: $viewing) {
                    ChatImageViewer(item: item, thumbnail: thumbnail, load: load)
                        .presentationBackground(.black)
                        .presentationCompactAdaptation(.none)
                }
            } else if failed {
                VStack(alignment: .leading, spacing: 6) {
                    Button("Retry image preview", systemImage: "arrow.clockwise") { retry += 1 }
                        .frame(minHeight: 44)
                    fallback()
                }
            } else {
                ProgressView("Loading image")
                    .font(.footnote)
                    .frame(maxWidth: 310, minHeight: 196)
                    .background(ConvokeStyle.panel, in: RoundedRectangle(cornerRadius: 16))
            }
        }
        .privacySensitive()
        .onDisappear {
            if !viewing { thumbnail = nil }
        }
        .task(id: retry) {
            guard thumbnail == nil else { return }
            failed = false
            do {
                try await Task.sleep(for: .milliseconds(140))
                let bytes = try await load()
                let result = try await ChatImage.decode(bytes, pixels: 800)
                try Task.checkCancellation()
                thumbnail = result
            } catch {
                if !Task.isCancelled { failed = true }
            }
        }
        .onChange(of: phase) { _, phase in
            if phase == .background {
                viewing = false
                store.clear()
            }
        }
    }

    private func load() async throws -> Data {
        try await store.bytes(item, bridge: bridge, chatID: chatID, messageID: messageID)
    }
}
