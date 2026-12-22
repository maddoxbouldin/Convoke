import Foundation
import ConvokeDomain

enum LastConversation {
    static func save(_ chat: String?, for device: UUID?) {
        guard let device else { return }
        UserDefaults.standard.set(chat, forKey: "desktop.lastConversation.\(device.uuidString)")
    }

    static func restore(for device: UUID?, from directory: WorkspaceState) -> ChatSummary? {
        if !directory.isWorkspace && directory.chats.count == 1 { return directory.chats.first }
        guard let device, let id = UserDefaults.standard.string(forKey: "desktop.lastConversation.\(device.uuidString)")
        else { return nil }
        // A stored ID is only a preference. The new pairing defines what can be shown.
        return directory.chats.first { $0.id == id }
    }
}
