import ConvokeDomain
import ConvokeRemote
import SwiftUI
import UniformTypeIdentifiers

struct SharedFilePreview: View {
    let session: ChatSession
    let service: DesktopBridge
    let request: ArtifactRequest
    @State private var bytes: Data?
    @State private var image: ChatImage?
    @State private var viewingImage = false
    @State private var exporting = false
    @State private var retry = 0
    @State private var error: String?
    @State private var saveFailed = false
    @Environment(\.scenePhase) private var phase
    @Environment(\.dismiss) private var dismiss

    private var available: Bool {
        !session.failed && service.allowsFileDownloads && request.matches(session.transcript?.detail)
    }

    var body: some View {
        Group {
            if !available {
                ContentUnavailableView("File unavailable", systemImage: "lock")
            } else if let image {
                Button { viewingImage = true } label: {
                    Image(decorative: image.image, scale: 1)
                        .resizable().scaledToFit()
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Open image \(request.item.name)")
                .accessibilityHint("Zoom, copy, share or save to Photos")
                .fullScreenCover(isPresented: $viewingImage) {
                    ChatImageViewer(item: request.item, thumbnail: image) {
                        guard available, let bytes else { throw DesktopConnectionError.expired }
                        return bytes
                    }
                }
            } else if let bytes {
                preview(bytes)
            } else if let error {
                ContentUnavailableView {
                    Label("Couldn’t open file", systemImage: "doc")
                } description: {
                    Text(verbatim: error)
                } actions: {
                    Button("Try again") { retry += 1 }
                }
            } else {
                ProgressView("Opening file")
            }
        }
        .navigationTitle(request.item.displayFilename ?? "File")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if available, bytes != nil {
                Button("Save to Files", systemImage: "square.and.arrow.down") { exporting = true }
            }
        }
        .fileExporter(isPresented: $exporting, item: bytes, contentTypes: [.data],
                      defaultFilename: request.item.exportFilename) { result in
            if case .failure = result { saveFailed = true }
        } onCancellation: {}
        .alert("Couldn’t save file", isPresented: $saveFailed) { Button("OK") {} }
        .task(id: phase == .active ? retry : nil) { await load() }
        .onChange(of: available) { _, valid in if !valid { clear() } }
        .onChange(of: phase) { _, phase in if phase == .background { clear() } }
    }

    @ViewBuilder private func preview(_ data: Data) -> some View {
        if data.count <= 512 * 1024, !data.contains(0), let text = String(data: data, encoding: .utf8) {
            let patches = SharedPatch.parse(text)
            if patches.isEmpty {
                ScrollView {
                    Text(verbatim: text).font(.system(.footnote, design: .monospaced))
                        .frame(maxWidth: .infinity, alignment: .leading).padding()
                        .textSelection(.enabled)
                }
            } else {
                List(patches.indices, id: \.self) { i in
                    PatchDisclosure(patch: patches[i], source: "Shared file")
                }
            }
        } else {
            ContentUnavailableView("Preview unavailable", systemImage: "doc",
                description: Text("Save this file to open it in another app. Text previews support UTF-8 files up to 512 KB."))
        }
    }

    private func load() async {
        guard available, phase == .active, bytes == nil else { return }
        error = nil
        do {
            let data = try await service.download(request.item, chatID: request.chatID, messageID: request.messageID)
            let thumbnail = request.item.isPreviewImage ? try? await ChatImage.decode(data, pixels: 1280) : nil
            guard !Task.isCancelled, available, phase == .active else { return }
            image = thumbnail
            bytes = data
        } catch {
            guard !Task.isCancelled else { return }
            switch error {
            case DesktopConnectionError.expired, DesktopConnectionError.forbidden, DesktopConnectionError.disconnected:
                session.onExpired()
            default:
                self.error = "Check your connection and confirm the file is still shared. Files must be 32 MB or smaller."
            }
        }
    }

    private func clear() {
        viewingImage = false
        image = nil
        exporting = false
        bytes = nil
        dismiss()
    }
}
