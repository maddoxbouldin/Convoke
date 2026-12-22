import PhotosUI
import AVFoundation
import ImageIO
import UIKit
import ConvokeDomain
import SwiftUI
import UniformTypeIdentifiers

struct SendFileButton: View {
    @Binding var incoming: UIImage?
    @Binding var preparing: Bool
    let stage: (ChatSession.Attachment) -> Void
    @State private var showingSources = false
    @State private var next: AttachmentSource?
    @State private var camera = false
    @State private var captured: UIImage?
    @State private var notice: String?
    @State private var choosing = false
    @State private var selection: URL?
    @State private var problem = false

    @State private var photo: PhotosPickerItem?
    @State private var picking = false

    var body: some View {
        Button { showingSources = true } label: {
            Image(systemName: "plus").font(.title3.weight(.medium))
                .frame(width: 44, height: 44).contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Add attachment")
        .disabled(incoming != nil || photo != nil || selection != nil || preparing)
        .sheet(isPresented: $showingSources, onDismiss: openSource) {
            AttachmentSheet { choice in
                next = choice
                showingSources = false
            }
        }
        .sheet(isPresented: $camera, onDismiss: {
            incoming = captured
            captured = nil
        }) {
            CameraCapture { image in
                captured = image
                camera = false
            }.ignoresSafeArea()
        }
        .task(id: incoming) {
            guard let image = incoming else { return }
            defer { incoming = nil }
            guard let bytes = await Self.compress(image) else {
                if !Task.isCancelled { problem = true }
                return
            }
            if !Task.isCancelled { stage(.init(name: "Photo.jpg", data: bytes)) }
        }
        .alert("Image attachment", isPresented: Binding(
            get: { notice != nil }, set: { if !$0 { notice = nil } }
        )) { Button("OK") { notice = nil } } message: { Text(notice ?? "") }
        .photosPicker(isPresented: $picking, selection: $photo, matching: .images)
        .task(id: photo) {
            guard let photo else { return }
            preparing = true
            defer { self.photo = nil; preparing = false }
            do {
                guard let bytes = try await photo.loadTransferable(type: Data.self),
                      let image = await Self.jpeg(bytes) else { throw CocoaError(.fileReadCorruptFile) }
                try Task.checkCancellation()
                stage(.init(name: "Photo.jpg", data: image))
            } catch { if !Task.isCancelled { problem = true } }
        }
        .fileImporter(isPresented: $choosing, allowedContentTypes: [.data]) { result in
            do { selection = try result.get() }
            catch CocoaError.userCancelled { return }
            catch { problem = true }
        }
        .task(id: selection) {
            guard let url = selection else { return }
            preparing = true
            defer { selection = nil; preparing = false }
            do {
                let bytes = try await Self.read(url)
                try Task.checkCancellation()
                stage(.init(name: url.lastPathComponent, data: bytes))
            } catch {
                if !Task.isCancelled { problem = true }
            }
        }
        .alert("Couldn’t attach this file", isPresented: $problem) {
            Button("OK") {}
        } message: {
            Text("Choose a readable, nonempty file up to \(AttachmentLimits.maxBytes / 1024) KB.")
        }
    }

    private func openSource() {
        defer { next = nil }
        switch next {
        case .camera:
            Task {
                guard UIImagePickerController.isSourceTypeAvailable(.camera) else {
                    notice = "No camera is available on this device."
                    return
                }
                if await AVCaptureDevice.requestAccess(for: .video) { camera = true }
                else { notice = "Allow camera access for Convoke in Settings to take a photo." }
            }
        case .photos: picking = true
        case .files: choosing = true
        case .paste:
            let clipboard = UIPasteboard.general
            if let image = clipboard.image {
                incoming = image
            } else if let url = clipboard.url, url.isFileURL {
                selection = url
            } else if let bytes = clipboard.data(forPasteboardType: UTType.pdf.identifier) {
                guard !bytes.isEmpty && bytes.count <= AttachmentLimits.maxBytes else { problem = true; return }
                stage(.init(name: "Document.pdf", data: bytes))
            } else {
                notice = "Copy an image or PDF, or choose Files to attach another document."
            }
        case nil: break
        }
    }

    @concurrent private static func compress(_ image: UIImage) async -> Data? {
        guard let bytes = image.jpegData(compressionQuality: 0.93) else { return nil }
        return await jpeg(bytes)
    }

    nonisolated static func jpeg(_ bytes: Data) async -> Data? {
        guard let source = CGImageSourceCreateWithData(bytes as CFData, nil) else { return nil }
        for size in [2048, 1536, 1024, 768, 512] {
            guard !Task.isCancelled else { return nil }
            let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: size]
            guard let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
            if let data = UIImage(cgImage: cg).jpegData(compressionQuality: 0.82),
               data.count <= AttachmentLimits.maxBytes { return data }
        }
        return nil
    }

    nonisolated private static func read(_ url: URL) async throws -> Data {
        guard url.startAccessingSecurityScopedResource() else { throw CocoaError(.fileReadNoPermission) }
        defer { url.stopAccessingSecurityScopedResource() }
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
