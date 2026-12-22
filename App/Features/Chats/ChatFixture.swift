#if DEBUG && targetEnvironment(simulator)
import ConvokeDomain
import UIKit

struct ChatFixture: ConvokeClient, ApprovalService, ArtifactService, AttachmentService {
    @MainActor private static var seeded = false
    @MainActor static func seedClipboard() {
        if !seeded, let png = UIImage(systemName: "photo")?.pngData() {
            UIPasteboard.general.setItems([["public.png": png]], options: [.localOnly: true])
            seeded = true
        }
    }

    let capabilities = Capabilities(version: 1, advertised: ["listChats", "readChat", "sendMessage"])
    let summary = ChatSummary(id: "gallery", title: "Preview check", status: "completed", updatedAt: "2026-01-01T00:00:00Z")
    func listChats() async throws -> [ChatSummary] { [summary] }
    func chat(id: String) async throws -> ChatDetail {
        if ProcessInfo.processInfo.arguments.contains("-ReplyFixture") {
            let raw = """
            {"id":"change","createdAt":"2026-01-01T11:00:00Z","finishedAt":"2026-01-01T11:10:39Z",
            "modelDisplay":{"provider":"Codex","model":"GPT-6.3-Astra","reasoning":"Medium"},
            "tokenTotals":{"main":3900000,"workers":0},
            "events":[{"type":"command_activity","files":[{"path":"example.swift","action":"edited","added":1,"removed":1}]}]}
            """
            let turn = try JSONDecoder().decode(ReplyTurn.self, from: Data(raw.utf8))
            let text = """
            **The update is installed.**

            ## What's new
            - Inline previews for images.
            - Open chats at the latest reply.

            ## Testing
            | Test | Result |
            |---|---|
            | Simulator | Passed |
            | Build | Passed |

            See [GitHub](https://github.com) for commit `d81c6a1`.
            """
            return ChatDetail(summary: summary, messages: [
                ChatMessage(id: "test", chatID: id, text: text, role: .assistant, turn: turn)
            ])
        }
        if ProcessInfo.processInfo.arguments.contains("-PasteFixture") {
            await Self.seedClipboard()
            return ChatDetail(summary: summary, messages: [], canSend: true)
        }
        var messages = (0..<80).map {
            ChatMessage(id: String($0), chatID: id, text: "Earlier message \($0)", role: .assistant)
        }
        for name in ["sent", "received"] {
            let image = ChatArtifact(id: name, name: name + ".png", kind: "image", canDownload: true)
            messages.append(ChatMessage(id: name, chatID: id, text: name, role: name == "sent" ? .user : .assistant, artifacts: [image]))
        }
        messages.append(ChatMessage(id: "end", chatID: id, text: "Last message", role: .assistant))
        return ChatDetail(summary: summary, messages: messages, canSend: true)
    }
    func download(_ artifact: ChatArtifact, chatID: String, messageID: String) async throws -> Data {
        try await MainActor.run {
            guard let bytes = UIImage(systemName: "photo")?.pngData() else { throw ConvokeError.incompatible }
            return bytes
        }
    }
    func sendAttachment(_ text: String, name: String, data: Data, chatID: String, operationID: UUID) throws {
        guard ProcessInfo.processInfo.arguments.contains("-PasteFixture"),
              text == "Check this", name == "Photo.jpg", data.starts(with: [0xff, 0xd8]) else {
            throw DesktopActionError.rejected
        }
    }
    func send(_ text: String, chatID: String, operationID: UUID) throws { throw ConvokeError.incompatible }
    func stop(chatID: String, runID: String) throws { throw ConvokeError.incompatible }
    func pending(chatID: String) -> [Approval] { [] }
    func decide(_ decision: Decision, approval: Approval, chatID: String) throws { throw ConvokeError.incompatible }
}
#endif
