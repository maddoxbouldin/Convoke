import SwiftUI
import ConvokeDomain
import ConvokeRemote
import UniformTypeIdentifiers

struct ArtifactRequest: Equatable {
    let chatID: String
    let messageID: String
    let item: ChatArtifact

    func matches(_ detail: ChatDetail?) -> Bool {
        guard let detail, detail.summary.id == chatID,
              let message = detail.messages.first(where: { $0.id == messageID }) else { return false }
        return message.chatID == chatID && message.artifacts.contains(item)
    }
}

struct ArtifactExporter: ViewModifier {
    let session: ChatSession
    let service: (any ArtifactService)?
    @Binding var request: ArtifactRequest?
    @Environment(\.scenePhase) private var phase
    @State private var data: Data?
    @State private var presenting = false
    @State private var notice: String?

    func body(content: Content) -> some View {
        content
            .task(id: request) {
                guard let request else { return }
                await prepare(request)
            }
            .fileExporter(isPresented: $presenting, item: data, contentTypes: [.data],
                          defaultFilename: request?.item.exportFilename) { result in
                guard request != nil else { return }
                switch result {
                case .success: finish("Saved to Files.")
                case .failure: finish("Couldn’t save the file. Try another location.")
                }
            } onCancellation: {
                finish()
            }
            .alert(notice ?? "", isPresented: Binding(
                get: { notice != nil }, set: { if !$0 { notice = nil } }
            )) {
                Button("OK") { notice = nil }
            }
            .onChange(of: request?.matches(session.transcript?.detail)) { _, matches in
                if matches == false { finish() }
            }
            .onChange(of: phase) { _, phase in
                if phase != .active { finish() }
            }
            .onDisappear { finish() }
    }

    private func prepare(_ target: ArtifactRequest) async {
        guard !Task.isCancelled, request == target else { return }
        guard let service, !session.busy, phase == .active,
              target.item.exportFilename != nil, target.matches(session.transcript?.detail)
        else { finish(); return }
        do {
            let bytes = try await service.download(target.item, chatID: target.chatID, messageID: target.messageID)
            guard !Task.isCancelled, request == target, target.matches(session.transcript?.detail),
                  phase == .active else { return }
            data = bytes
            presenting = true
        } catch {
            guard !Task.isCancelled, request == target else { return }
            switch error {
            case DesktopConnectionError.expired, DesktopConnectionError.forbidden, DesktopConnectionError.disconnected:
                finish()
                session.onExpired()
            case DesktopActionError.rejected, DesktopConnectionError.http(404), DesktopConnectionError.invalidInput:
                finish("This file is no longer available. Check the latest message on your desktop.")
            default:
                finish("Couldn’t download the file. Check your connection and try again. Files must be 32 MB or smaller.")
            }
        }
    }

    private func finish(_ message: String? = nil) {
        presenting = false
        data = nil
        request = nil
        notice = message
    }
}
