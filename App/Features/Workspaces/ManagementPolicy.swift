import ConvokeDomain
import Foundation

enum ManagementInput {
    static func validMessage(_ text: String) -> Bool {
        text.utf16.count <= 20_000 && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    static func title(_ text: String) -> String? {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return (1...120).contains(clean.utf16.count) ? clean : nil
    }
}

extension WorkspaceState {
    var canCreateChat: Bool { isWorkspace && canWrite }

    func hasProject(_ id: String?) -> Bool {
        guard let id else { return true }
        return isRemoteID(id) && projects.contains { $0.id == id }
    }
}

extension ModelCatalog {
    func allows(_ choice: ModelSelection) -> Bool {
        guard let provider = providers.first(where: { $0.id == choice.provider }),
              let model = provider.models.first(where: { $0.id == choice.model }) else { return false }
        if let mode = choice.reasoningMode, !model.modes.contains(where: { $0.id == mode }) { return false }
        if let tier = choice.serviceTier, !model.serviceTiers.contains(where: { $0.id == tier }) { return false }
        return true
    }
}

extension DesktopState {
    func canMessage(_ id: String) -> Bool {
        canWrite && isRemoteID(id) && id != "lead" && worker?.id == id && worker?.canSend == true
            && detail.agents.contains { $0.id == id }
    }

    func permits(_ change: QueueChange, for item: QueueItem) -> Bool {
        guard canWrite, item.fileNames.isEmpty, !item.steering, queue.contains(item), isRemoteID(item.id),
              (0...9_007_199_254_740_991).contains(item.version) else { return false }
        switch change {
        case .remove: return true
        case .edit(let text): return text != item.text && ManagementInput.validMessage(text)
        case .steer: return detail.summary.status == "running" && detail.canSteer && !queuePaused
        }
    }

    func permits(_ mode: AccessMode, runID: String) -> Bool {
        canWrite && isRemoteID(runID) && accessRunID == runID && accessMode != nil && accessMode != mode
    }
}
