import ConvokeDomain
import ConvokeRemote
import Photos
import SwiftUI
import UIKit
import UniformTypeIdentifiers

struct ChatImageViewer: View {
    let item: ChatArtifact
    let thumbnail: ChatImage
    let load: @MainActor () async throws -> Data
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @State private var original: Data?
    @State private var preview: ChatImage?
    @State private var sharing = false
    @State private var exporting = false
    @State private var saving = false
    @State private var notice: String?
    @State private var retry = 0
    @State private var failed = false

    private var image: ChatImage { preview ?? thumbnail }

    var body: some View {
        VStack(spacing: 0) {
            controls.padding(.horizontal, 12).padding(.top, 12)
            ZoomableChatImage(image: image.image)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityLabel(item.name)
            if failed {
                Button("Reload original", systemImage: "arrow.clockwise") { retry += 1 }
                    .frame(minHeight: 44)
            } else if original == nil {
                ProgressView().tint(.white)
            }
            Text(verbatim: item.name)
                .font(.footnote).foregroundStyle(.secondary)
                .lineLimit(1).truncationMode(.middle)
                .padding(.horizontal).padding(.vertical, 16)
        }
        .background(Color.black.ignoresSafeArea())
        .preferredColorScheme(.dark)
        .tint(.white)
        .privacySensitive()
        .task(id: retry) {
            failed = false
            do {
                let bytes = try await load()
                let large = try await ChatImage.decode(bytes, pixels: 3072)
                try Task.checkCancellation()
                preview = large
                original = bytes
            } catch {
                if !Task.isCancelled { failed = true }
            }
        }
        .onChange(of: phase) { _, next in
            if next == .background { dismiss() }
        }
        .sheet(isPresented: $sharing) {
            if let original {
                ImageShareSheet(image: UIImage(data: original) ?? UIImage(cgImage: image.image))
                    .presentationDetents([.medium, .large])
            }
        }
        .fileExporter(isPresented: $exporting, item: original, contentTypes: [UTType(image.type) ?? .data],
                      defaultFilename: item.exportFilename) { result in
            if case .failure = result { notice = "Couldn’t save the image to Files." }
        } onCancellation: {}
        .alert(notice ?? "", isPresented: Binding(get: { notice != nil }, set: { if !$0 { notice = nil } })) {
            Button("OK") { notice = nil }
        }
    }

    private var controls: some View {
        HStack(spacing: 6) {
            Button("Close", systemImage: "xmark") { dismiss() }
                .labelStyle(.iconOnly)
            Spacer()
            if saving {
                ProgressView().frame(width: 44, height: 44)
            } else {
                Button("Download to Photos", systemImage: "arrow.down.to.line") {
                    guard let original else { return }
                    saving = true
                    Task { await saveToPhotos(original) }
                }
                .labelStyle(.iconOnly)
                .disabled(original == nil)
            }
            Menu {
                Button("Copy Image", systemImage: "doc.on.doc") {
                    guard let original else { return }
                    UIPasteboard.general.setData(original, forPasteboardType: image.type)
                    AccessibilityNotification.Announcement("Image copied").post()
                }
                Button("Share…", systemImage: "square.and.arrow.up") { sharing = true }
                Button("Save to Files", systemImage: "folder") { exporting = true }
            } label: {
                Image(systemName: "ellipsis").frame(width: 44, height: 44).contentShape(Circle())
            }
            .accessibilityLabel("Image options")
            .disabled(original == nil)
        }
        .buttonStyle(ImageControlStyle())
        .font(.body.weight(.semibold))
    }

    private func saveToPhotos(_ data: Data) async {
        defer { saving = false }
        let access = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
        guard access == .authorized || access == .limited else {
            notice = "Photos access is off. You can still use Save to Files in Image options."
            return
        }
        do {
            try await PHPhotoLibrary.shared().performChanges {
                PHAssetCreationRequest.forAsset().addResource(with: .photo, data: data, options: nil)
            }
            notice = "Saved to Photos."
        } catch {
            notice = "Photos couldn’t save this image. Try Save to Files in Image options."
        }
    }
}

private struct ImageControlStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .frame(width: 44, height: 44)
            .background(.thinMaterial, in: Circle())
            .opacity(enabled ? (configuration.isPressed ? 0.6 : 1) : 0.4)
    }
}

private struct ImageShareSheet: UIViewControllerRepresentable {
    let image: UIImage
    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [image], applicationActivities: nil)
    }
    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

private struct ZoomableChatImage: UIViewRepresentable {
    let image: CGImage

    func makeUIView(context: Context) -> ImageScrollView { ImageScrollView(frame: .zero) }

    func updateUIView(_ scroll: ImageScrollView, context: Context) {
        if scroll.photo.image?.cgImage !== image { scroll.photo.image = UIImage(cgImage: image) }
    }

    final class ImageScrollView: UIScrollView, UIScrollViewDelegate {
        let photo = UIImageView()
        private var viewport = CGSize.zero

        override init(frame: CGRect) {
            super.init(frame: frame)
            maximumZoomScale = 6
            showsVerticalScrollIndicator = false
            showsHorizontalScrollIndicator = false
            delegate = self
            photo.contentMode = .scaleAspectFit
            addSubview(photo)
            let tap = UITapGestureRecognizer(target: self, action: #selector(toggleZoom(_:)))
            tap.numberOfTapsRequired = 2
            addGestureRecognizer(tap)
        }

        required init?(coder: NSCoder) { return nil }

        override func layoutSubviews() {
            super.layoutSubviews()
            guard viewport != bounds.size else { return }
            viewport = bounds.size
            setZoomScale(1, animated: false)
            photo.frame = CGRect(origin: .zero, size: viewport)
            contentSize = viewport
        }

        func viewForZooming(in scrollView: UIScrollView) -> UIView? { photo }

        @objc private func toggleZoom(_ tap: UITapGestureRecognizer) {
            if zoomScale > 1 {
                setZoomScale(1, animated: true)
            } else {
                let point = tap.location(in: photo)
                let size = CGSize(width: bounds.width / 2.5, height: bounds.height / 2.5)
                zoom(to: CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2,
                                width: size.width, height: size.height), animated: true)
            }
        }
    }
}
