import ConvokeDomain
import SwiftUI
import UniformTypeIdentifiers

struct SendFileButton: View {
    let attach: (ChatSession.Attachment) -> Void
    @State private var choosing = false
    @State private var selection: URL?
    @State private var problem = false

    var body: some View {
        Button {
            choosing = true
        } label: {
            Label("Attach a file", systemImage: "plus")
                .labelStyle(.iconOnly)
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(ConvokeStyle.muted)
                .frame(width: 36, height: 36)
                .background(ConvokeStyle.raised, in: Circle())
                .frame(width: 44, height: 44)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(selection != nil)
        .fileImporter(isPresented: $choosing, allowedContentTypes: [.data]) { result in
            do { selection = try result.get() }
            catch { problem = true }
        }
        .task(id: selection) {
            guard let url = selection else { return }
            defer { selection = nil }
            do {
                let bytes = try await Self.read(url)
                try Task.checkCancellation()
                attach(ChatSession.Attachment(name: url.lastPathComponent, data: bytes))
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
