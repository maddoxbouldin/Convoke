import Foundation
import ConvokeDomain
import ConvokeNetworking

extension DesktopV1.Snapshot {
    func desktopState(chat: Chat, agentID: String?) throws -> DesktopState {
        let worker = try agentID.map { id -> WorkerDetail in
            guard id != "lead", let lane = chat.agent, lane.id == id,
                  let agent = chat.agents?.first(where: { $0.id == id }) else {
                throw DesktopActionError.rejected
            }
            let messages = try (lane.messages ?? []).map { message -> ChatMessage in
                guard let role = ChatMessage.Role(rawValue: message.role) else { throw ConvokeError.incompatible }
                return ChatMessage(id: message.id, chatID: chat.id, text: message.text, role: role,
                                   fileNames: message.fileNames ?? [],
                                   blocks: roleBlocks(role, message.runId, in: lane.turns, agent: id, text: message.text))
            }
            guard Set(messages.map(\.id)).count == messages.count else { throw ConvokeError.incompatible }
            let known = ["ready", "queued", "planning", "running", "completed", "failed",
                         "waiting_for_input", "cancelled"].contains(agent.status)
            return WorkerDetail(id: id, assignment: lane.assignment, text: lane.text, messages: messages,
                                canSend: canWrite && known && lane.canSend == true,
                                model: agent.model?.label, activity: lane.activity, update: lane.update,
                                blocks: lane.turn?.replyBlocks(agent: id, text: lane.text, update: lane.update) ?? [])
        }
        let queue = (chat.queue ?? []).map {
            QueueItem(id: $0.id, text: $0.text, steering: $0.steering, version: $0.version, fileNames: $0.fileNames ?? [])
        }
        guard Set(queue.map(\.id)).count == queue.count, queue.allSatisfy({
            isRemoteID($0.id) && (0...9_007_199_254_740_991).contains($0.version)
        }) else { throw ConvokeError.incompatible }
        let access = chat.permissions.flatMap { AccessMode(rawValue: $0.accessMode) }
        // Applying access can immediately approve outstanding requests, even hidden ones.
        var runID: String?
        if canWrite, access != nil, let permissions = chat.permissions, permissions.granted,
           permissions.approvals.count == approvals.count, let id = permissions.runId, isRemoteID(id) {
            runID = id
        }
        return DesktopState(detail: detail, worker: worker, queue: queue, queuePaused: chat.queuePaused == true,
                            accessMode: access, accessRunID: runID, model: chat.model?.label,
                            canChangeModel: capabilities.supports(.changeModel), canOpen: canOpen,
                            canWrite: canWrite, approvals: approvals)
    }
}

private extension DesktopDisplay {
    var label: String { [provider, model, reasoning].filter { !$0.isEmpty }.joined(separator: " · ") }
}

extension DesktopCatalog {
    var domain: ModelCatalog {
        let choices = providers.map { provider in
            let models = provider.models.map { model in
                let modes = model.modes.map { ReasoningMode(id: $0.id, label: $0.label) }
                let tiers = (model.serviceTiers ?? []).map { ReasoningMode(id: $0.id, label: $0.label) }
                return ModelOption(id: model.id, label: model.label, modes: modes,
                                   defaultMode: modes.first { $0.id == model.defaultMode }?.id,
                                   serviceTiers: tiers,
                                   defaultServiceTier: tiers.first { $0.id == model.defaultServiceTier }?.id)
            }
            return ModelProvider(id: provider.id, label: provider.label, models: models)
        }
        let current = selection.flatMap { item -> ModelSelection? in
            guard let provider = choices.first(where: { $0.id == item.provider }),
                  let model = provider.models.first(where: { $0.id == item.model }) else { return nil }
            return ModelSelection(provider: provider.id, model: model.id,
                                  reasoningMode: model.modes.first { $0.id == item.reasoningMode }?.id,
                                  serviceTier: model.serviceTiers.first { $0.id == item.serviceTier }?.id)
        }
        return ModelCatalog(providers: choices, selection: current)
    }

    func validate(_ item: ModelSelection) throws -> DesktopSelection {
        guard let provider = providers.first(where: { $0.id == item.provider }),
              let model = provider.models.first(where: { $0.id.utf8.elementsEqual(item.model.utf8) }),
              item.serviceTier.map({ tier in model.serviceTiers?.contains { $0.id == tier } == true }) ?? true,
              item.reasoningMode.map({ mode in model.modes.contains { $0.id == mode } }) ?? true else {
            throw DesktopActionError.rejected
        }
        // An empty tier clears an existing override. Legacy desktops expect no key.
        let speed = model.serviceTiers?.isEmpty == false ? (item.serviceTier ?? "") : nil
        return DesktopSelection(provider: provider.id, model: model.id,
                                reasoningMode: item.reasoningMode, serviceTier: speed)
    }
}
