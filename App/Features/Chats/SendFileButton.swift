import ConvokeDomain
import CoreTransferable
import ImageIO
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

struct SendFileButton: View {
    let attach: (ChatSession.Attachment) -> Void

    let onImportingChange: (Bool) -> Void

    init(onImportingChange: @escaping (Bool) -> Void = { _ in },
         attach: @escaping (ChatSession.Attachment) -> Void) {
        self.onImportingChange = onImportingChange
        self.attach = attach
    }

    @State private var showingFiles = false
    @State private var showingPhotos = false
    @State private var selectedFile: URL?
    @State private var selectedPhoto: PhotosPickerItem?
    @State private var problem = false

    var body: some View {
        Menu {
            Button("Photo Library", systemImage: "photo.on.rectangle") {
                showingPhotos = true
            }
            Button("Files", systemImage: "folder") {
                showingFiles = true
            }
        } label: {
            Group {
                if selectedFile != nil || selectedPhoto != nil {
                    ProgressView().accessibilityLabel("Preparing attachment")
                } else {
                    Label("Add attachment", systemImage: "plus").labelStyle(.iconOnly)
                }
            }
                .font(.system(size: 20, weight: .medium))
                .foregroundStyle(ConvokeStyle.text)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(selectedFile != nil || selectedPhoto != nil)
        .onChange(of: selectedFile != nil || selectedPhoto != nil) { _, importing in
            onImportingChange(importing)
        }
        .onDisappear { onImportingChange(false) }
        .fileImporter(isPresented: $showingFiles, allowedContentTypes: [.data]) { result in
            do { selectedFile = try result.get() }
            catch { problem = true }
        }
        .photosPicker(isPresented: $showingPhotos, selection: $selectedPhoto,
                      matching: .any(of: [.images, .videos]), preferredItemEncoding: .current)
        .task(id: selectedFile) {
            guard let url = selectedFile else { return }
            defer { selectedFile = nil }
            do {
                let bytes = try await Self.readDocument(url)
                try Task.checkCancellation()
                attach(ChatSession.Attachment(name: url.lastPathComponent, data: bytes))
            } catch {
                if !Task.isCancelled { problem = true }
            }
        }
        .task(id: selectedPhoto) {
            guard let item = selectedPhoto else { return }
            defer { selectedPhoto = nil }
            do {
                guard let media = try await item.loadTransferable(type: PickedMedia.self) else {
                    throw CocoaError(.fileReadUnknown)
                }
                try Task.checkCancellation()
                attach(ChatSession.Attachment(name: media.name, data: media.data))
            } catch {
                if !Task.isCancelled { problem = true }
            }
        }
        .alert("Couldn’t add attachment", isPresented: $problem) {
            Button("OK") {}
        } message: {
            Text("Choose a readable, nonempty photo, video, or file up to \(AttachmentLimits.maxBytes / 1024) KB.")
        }
    }

    nonisolated private static func readDocument(_ url: URL) async throws -> Data {
        guard url.startAccessingSecurityScopedResource() else { throw CocoaError(.fileReadNoPermission) }
        defer { url.stopAccessingSecurityScopedResource() }
        return try read(url)
    }

    nonisolated fileprivate static func read(_ url: URL) throws -> Data {
        let info = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard info.isRegularFile == true, info.isSymbolicLink != true, let size = info.fileSize,
              (1...AttachmentLimits.maxBytes).contains(size) else { throw CocoaError(.fileReadTooLarge) }
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        guard let bytes = try handle.read(upToCount: size + 1), bytes.count == size else {
            throw CocoaError(.fileReadCorruptFile)
        }
        return bytes
    }
}

private struct PickedMedia: Transferable {
    let name: String
    let data: Data

    init(file: URL) throws {
        // Downsample at the source so a full-resolution camera image never
        // becomes a full-size bitmap in the app. Leave Files and videos intact.
        let info = try file.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey])
        if info.isRegularFile == true, info.isSymbolicLink != true,
           (info.fileSize ?? 0) > AttachmentLimits.maxBytes,
           let source = CGImageSourceCreateWithURL(file as CFURL, nil) {
            name = file.deletingPathExtension().lastPathComponent + ".jpg"
            data = try Self.jpeg(source)
        } else {
            name = file.lastPathComponent
            data = try SendFileButton.read(file)
        }
    }

    private static func jpeg(_ source: CGImageSource) throws -> Data {
        for edge in [2048, 1536, 1024, 768] {
            try Task.checkCancellation()
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: edge
            ]
            guard let thumbnail = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
            else { throw CocoaError(.fileReadCorruptFile) }
            let bytes = NSMutableData()
            guard let destination = CGImageDestinationCreateWithData(
                bytes, UTType.jpeg.identifier as CFString, 1, nil
            ) else { throw CocoaError(.fileWriteUnknown) }
            CGImageDestinationAddImage(destination, thumbnail,
                                       [kCGImageDestinationLossyCompressionQuality: 0.82] as CFDictionary)
            if CGImageDestinationFinalize(destination), bytes.length <= AttachmentLimits.maxBytes {
                return bytes as Data
            }
        }
        throw CocoaError(.fileReadTooLarge)
    }

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .image) { try Self(file: $0.file) }
        FileRepresentation(importedContentType: .movie) { try Self(file: $0.file) }
    }
}
