import SwiftUI
import ImageIO
import Photos
import ConvokeRemote
import ConvokeDomain

enum PreviewDecoder {
    @concurrent static func decode(_ data: Data, limit: Int) async throws -> CGImage {
        try Task.checkCancellation()
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceShouldCacheImmediately: true,
                kCGImageSourceThumbnailMaxPixelSize: limit
              ] as CFDictionary) else { throw CocoaError(.fileReadCorruptFile) }
        return image
    }
}

struct ChatImage: View {
    let request: ArtifactRequest
    let service: any ArtifactService
    let session: ChatSession
    let outgoing: Bool
    @State private var thumbnail: CGImage?
    @State private var failed = false
    @State private var attempt = 0
    @State private var opened = false

    var body: some View {
        Button {
            if failed { attempt += 1 } else { opened = true }
        } label: {
            ZStack {
                if let thumbnail {
                    Image(decorative: thumbnail, scale: 1)
                        .resizable().scaledToFit()
                        .clipShape(.rect(cornerRadius: 16))
                } else if failed {
                    Label("Retry image", systemImage: "arrow.clockwise")
                } else {
                    ProgressView("Loading image")
                }
            }
            .frame(height: 182)
            .frame(maxWidth: 290, alignment: outgoing ? .trailing : .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(thumbnail == nil && !failed)
        .accessibilityLabel((failed ? "Retry image, " : "Open image, ") + (request.item.displayFilename ?? "Attachment"))
        .frame(maxWidth: .infinity, alignment: outgoing ? .trailing : .leading)
        .privacySensitive()
        .task(id: attempt) {
            guard thumbnail == nil else { return }
            failed = false
            do {
                // Let rapid scrolling settle before requesting original bytes.
                try await Task.sleep(for: .milliseconds(220))
                let data = try await load()
                let decoded = try await PreviewDecoder.decode(data, limit: 720)
                try Task.checkCancellation()
                thumbnail = decoded
            } catch {
                if !Task.isCancelled { failed = true }
            }
        }
        .sheet(isPresented: $opened) {
            ImageViewer(name: request.item.exportFilename ?? "Image", load: load)
        }
    }

    private func load() async throws -> Data {
        for retry in 0...24 {
            try Task.checkCancellation()
            guard request.matches(session.transcript?.detail) else { throw CancellationError() }
            do {
                let data = try await service.download(request.item, chatID: request.chatID, messageID: request.messageID)
                guard request.matches(session.transcript?.detail) else { throw CancellationError() }
                return data
            } catch DesktopConnectionError.busy where retry < 24 {
                try await Task.sleep(for: .milliseconds(350))
            } catch let error as DesktopConnectionError where [.expired, .forbidden, .disconnected].contains(error) {
                if !Task.isCancelled { session.onExpired() }
                throw error
            }
        }
        throw DesktopConnectionError.busy
    }
}

private struct ImageViewer: View {
    @Environment(\.dismiss) private var dismiss
    let name: String
    let load: @MainActor () async throws -> Data
    @State private var data: Data?
    @State private var image: CGImage?
    @State private var attempt = 0
    @State private var failed = false
    @State private var exporting = false
    @State private var saving = false
    @State private var notice: String?
    @State private var zoom: CGFloat = 1
    @GestureState private var pinch: CGFloat = 1

    var body: some View {
        NavigationStack {
            ZStack {
                ConvokeStyle.canvas.ignoresSafeArea()
                if let image {
                    GeometryReader { bounds in
                        let scale = min(5, max(1, zoom * pinch))
                        ScrollView([.horizontal, .vertical]) {
                            Image(decorative: image, scale: 1)
                                .resizable().scaledToFit()
                                .frame(width: bounds.size.width * scale, height: bounds.size.height * scale)
                                .accessibilityLabel(name)
                        }
                        .simultaneousGesture(MagnifyGesture()
                            .updating($pinch) { value, state, _ in state = value.magnification }
                            .onEnded { zoom = min(5, max(1, zoom * $0.magnification)) })
                    }
                } else if failed {
                    ContentUnavailableView {
                        Label("Image unavailable", systemImage: "photo")
                    } actions: { Button("Retry") { attempt += 1 } }
                } else { ProgressView("Opening image…") }
            }
            .privacySensitive()
            .navigationTitle(name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Menu("Save", systemImage: "square.and.arrow.down") {
                        Button("Save to Photos", systemImage: "photo") {
                            guard let data else { return }
                            saving = true
                            Task { await save(data) }
                        }
                        Button("Save to Files", systemImage: "folder") { exporting = true }
                    }
                    .disabled(data == nil || saving)
                }
            }
        }
        .task(id: attempt) {
            failed = false
            do {
                let bytes = try await load()
                let decoded = try await PreviewDecoder.decode(bytes, limit: 3072)
                try Task.checkCancellation()
                data = bytes
                image = decoded
            } catch { if !Task.isCancelled { failed = true } }
        }
        .fileExporter(isPresented: $exporting, item: data, contentTypes: [.data], defaultFilename: name) { result in
            if case .failure = result { notice = "Couldn’t save to Files." }
        }
        .alert(notice ?? "", isPresented: Binding(get: { notice != nil }, set: { if !$0 { notice = nil } })) {
            Button("OK") { notice = nil }
        }
    }

    private func save(_ bytes: Data) async {
        defer { saving = false }
        guard await PHPhotoLibrary.requestAuthorization(for: .addOnly) == .authorized else {
            notice = "Allow adding photos in Settings or choose Save to Files."
            return
        }
        do {
            try await PHPhotoLibrary.shared().performChanges {
                PHAssetCreationRequest.forAsset().addResource(with: .photo, data: bytes, options: nil)
            }
            notice = "Saved to Photos."
        } catch { notice = "Couldn’t add this image to Photos. Try Save to Files." }
    }
}
