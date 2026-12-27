import ConvokeDomain
import Foundation
import Observation

@MainActor @Observable
final class ChatSession {
    enum Screen: Equatable {
        case list
        case chat(String)
    }

    enum Destination: Equatable {
        case lead
        case file(name: String, data: Data)
        case steer(runID: String?)
        case answer(ChatQuestion)

        var question: ChatQuestion? {
            if case .answer(let question) = self { return question }
            return nil
        }
    }

    enum Action: Equatable {
        case send(String, to: Destination = .lead)
        case stop(String)
        case decide(Decision, Approval)
    }

    struct Transcript: Equatable {
        let detail: ChatDetail
        let canSend: Bool
        let canSteer: Bool
        let canAnswer: Bool
        let stopRunID: String?
        let approvals: [Approval]
        let queueCount: Int
        let queuePaused: Bool
        let model: String?
        let canChangeModel: Bool
        let canWrite: Bool

        func permits(_ action: Action) -> Bool {
            switch action {
            case .send(let text, let destination):
                guard text.utf16.count <= 20_000 else { return false }
                let hasText = !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                switch destination {
                case .file(_, let data): return canSend && !data.isEmpty && data.count <= AttachmentLimits.maxBytes
                case .lead: return hasText && canSend
                case .steer(let run): return hasText && canSteer && run == detail.stopRunId
                case .answer(let question): return hasText && canAnswer && question == detail.question
                }
            case .stop(let run): return stopRunID == run
            case .decide(_, let approval): return approvals.contains(approval)
            }
        }
    }

    struct SendIntent {
        let id = UUID()
        let text: String
        let destination: Destination
    }

    struct Attachment: Equatable {
        let name: String
        let data: Data
    }

    private struct Drafts {
        var message = ""
        var answer: (question: ChatQuestion, text: String)?
        var attachment: Attachment?
    }

    private let client: any ConvokeClient & ApprovalService
    var supportsFiles: Bool { client is any AttachmentService }
    var management: (any DesktopManagement)? { client as? any DesktopManagement }
    let onExpired: @MainActor () -> Void
    let canCreateChat: Bool
    private(set) var sections: [ChatSection]?
    private(set) var transcript: Transcript?
    private(set) var failed = false
    private(set) var directoryFailed = false
    private var suspendedChat: String?
    private var pausedWhileSuspended = false
    private(set) var busy = false
    private(set) var notice: String?
    private(set) var uncertain: [String: SendIntent] = [:]
    private var drafts: [String: Drafts] = [:]
    private var approvalsByChat: [String: String] = [:]
    var hasUnsent: Bool { !uncertain.isEmpty || drafts.keys.contains { hasDraft($0) } }

    func hasDraft(_ id: String) -> Bool {
        guard let draft = drafts[id] else { return false }
        return draft.attachment != nil || !draft.message.isEmpty || draft.answer?.text.isEmpty == false
    }

    func awaitingApproval(_ chat: ChatSummary) -> Bool {
        approvalsByChat[chat.id] == chat.updatedAt &&
            (chat.status == "waiting_for_input" || chat.sidebarStatus == "waiting_for_input")
    }
    var confirmation: Action?

    private var screen: Screen?
    @ObservationIgnored private var work: Task<Void, Never>?

    init(client: any ConvokeClient & ApprovalService, directory: WorkspaceState? = nil,
         onExpired: @escaping @MainActor () -> Void) {
        self.client = client
        self.canCreateChat = directory?.canCreateChat == true
        self.sections = directory.map { ChatSection.grouped($0.chats) }
        self.onExpired = onExpired
    }

    func draft(in id: String, answering question: ChatQuestion? = nil) -> String {
        guard let question else { return drafts[id]?.message ?? "" }
        guard let answer = drafts[id]?.answer, answer.question == question else { return "" }
        return answer.text
    }

    func edit(_ text: String, in id: String, answering question: ChatQuestion? = nil) {
        guard screen == .chat(id), !busy, uncertain[id] == nil, let transcript,
              transcript.detail.question == question else { return }
        if let question {
            guard transcript.canAnswer else { return }
            drafts[id, default: Drafts()].answer = (question, text)
        } else if transcript.canSend {
            drafts[id, default: Drafts()].message = text
        }
    }

    func attachment(in id: String) -> Attachment? { drafts[id]?.attachment }

    func setAttachment(_ attachment: Attachment?, in id: String) {
        guard screen == .chat(id), !busy, uncertain[id] == nil, transcript?.canSend == true, supportsFiles else { return }
        if let attachment {
            guard (1...AttachmentLimits.maxBytes).contains(attachment.data.count) else { return }
        }
        drafts[id, default: Drafts()].attachment = attachment
    }

    func open(_ target: Screen) {
        pausedWhileSuspended = false
        if suspendedChat != nil && target == screen { return }
        if screen != target { notice = nil }
        screen = target
        transcript = nil
        confirmation = nil
        failed = false
        busy = false
        schedule(target)
    }

    func pause(_ target: Screen) {
        guard screen == target else { return }
        if suspendedChat != nil {
            pausedWhileSuspended = true
            return
        }
        screen = nil
        work?.cancel()
        transcript = nil
        confirmation = nil
        busy = false
    }

    // A model or access sheet uses the same single-flight connection. Keep the
    // last transcript visible while handing the connection to the sheet.
    func beginComposerSettings(in id: String) async -> Bool {
        guard screen == .chat(id), !busy, suspendedChat == nil else { return false }
        suspendedChat = id
        work?.cancel()
        await work?.value
        guard !Task.isCancelled, screen == .chat(id), suspendedChat == id else {
            endComposerSettings(in: id)
            return false
        }
        return true
    }

    func endComposerSettings(in id: String) {
        guard suspendedChat == id else { return }
        suspendedChat = nil
        if pausedWhileSuspended {
            pausedWhileSuspended = false
            pause(.chat(id))
        } else if screen == .chat(id) {
            schedule(.chat(id))
        }
    }

    func refreshDirectory() async {
        guard !busy, suspendedChat == nil else { return }
        let previous = work
        previous?.cancel()
        let read = Task {
            await previous?.value
            guard !Task.isCancelled else { return }
            do {
                try await loadDirectory()
            } catch {
                guard !Task.isCancelled else { return }
                directoryFailed = true
                let caps = await client.capabilities
                if !Task.isCancelled && !caps.supports(.listChats) {
                    sections = nil
                    onExpired()
                }
            }
        }
        work = read
        await read.value
        if !read.isCancelled, let screen { schedule(screen) }
    }

    private func loadDirectory() async throws {
        let caps = await client.capabilities
        guard caps.supports(.listChats), caps.supports(.readChat) else {
            throw ConvokeError.unsupported(.listChats)
        }
        try Task.checkCancellation()
        let rows = try await client.listChats()
        try Task.checkCancellation()
        sections = ChatSection.grouped(rows)
        directoryFailed = false
    }

    func submit(_ action: Action, in id: String) {
        guard screen == .chat(id), !busy, transcript?.permits(action) == true else { return }
        if case .send(let text, let destination) = action {
            guard draft(in: id, answering: destination.question) == text, uncertain[id] == nil else { return }
            switch destination {
            case .file(let name, let data):
                guard attachment(in: id) == Attachment(name: name, data: data) else { return }
            case .lead, .steer:
                guard attachment(in: id) == nil else { return }
            case .answer:
                break
            }
        }
        confirmation = nil
        busy = true
        notice = nil
        schedule(.chat(id), action: action)
    }

    func startNewMessage(in id: String) {
        guard screen == .chat(id), !busy, let intent = uncertain[id] else { return }
        clear(intent, in: id)
    }

    private func clear(_ intent: SendIntent, in id: String) {
        guard uncertain[id]?.id == intent.id else { return }
        uncertain[id] = nil
        if let question = intent.destination.question {
            if drafts[id]?.answer?.question == question { drafts[id]?.answer = nil }
        } else {
            drafts[id]?.message = ""
            if case .file = intent.destination { drafts[id]?.attachment = nil }
        }
    }

    // The bridge is single-flight. Drain a cancelled read before starting its replacement.
    private func schedule(_ target: Screen, action: Action? = nil) {
        let previous = work
        previous?.cancel()
        work = Task {
            await previous?.value
            guard !Task.isCancelled else { return }
            if let action, case .chat(let id) = target {
                await perform(action, in: id)
            }
            var backoff = 7
            while !Task.isCancelled {
                var interval = 5
                do {
                    switch target {
                    case .list:
                        try await loadDirectory()
                    case .chat(let id):
                        let fresh = try await read(id)
                        try Task.checkCancellation()
                        if let confirmation, !fresh.permits(confirmation) {
                            self.confirmation = nil
                            notice = "This action changed. Review the latest chat."
                        }
                        if transcript != fresh { transcript = fresh }
                        let stamp = fresh.approvals.isEmpty ? nil : fresh.detail.summary.updatedAt
                        if approvalsByChat[id] != stamp { approvalsByChat[id] = stamp }
                        if fresh.detail.summary.status == "running" { interval = 2 }
                    }
                    busy = false
                    failed = false
                    backoff = 7
                } catch {
                    guard !Task.isCancelled else { return }
                    transcript = nil
                    confirmation = nil
                    if target == .list { directoryFailed = true }
                    failed = true
                    busy = false
                    let caps = await client.capabilities
                    guard !Task.isCancelled else { return }
                    if (!caps.supports(.readChat) || !caps.supports(.listChats)) {
                        drafts = [:]
                        uncertain = [:]
                        sections = nil
                        onExpired()
                        return
                    }
                    interval = backoff
                    backoff = min(28, backoff * 2)
                }
                do { try await Task.sleep(for: .seconds(interval)) } catch { return }
            }
        }
    }

    private func read(_ id: String) async throws -> Transcript {
        let caps = await client.capabilities
        guard caps.supports(.readChat) else { throw ConvokeError.unsupported(.readChat) }
        try Task.checkCancellation()
        let detail: ChatDetail
        let requests: [Approval]
        let canWrite: Bool
        let queuePaused: Bool
        let queueCount: Int
        var model: String?
        var canChangeModel = false
        if let management {
            let snapshot = try await management.desktopState(chatID: id, agentID: nil)
            detail = snapshot.detail
            requests = snapshot.approvals
            canWrite = snapshot.canWrite
            queuePaused = snapshot.queuePaused
            queueCount = snapshot.queue.count
            model = snapshot.model
            canChangeModel = canWrite && snapshot.canChangeModel && detail.summary.status != "running"
        } else {
            detail = try await client.chat(id: id)
            try Task.checkCancellation()
            guard detail.summary.id == id else { throw ConvokeError.incompatible }
            requests = caps.supports(.resolveApproval) ? try await client.pending(chatID: id) : []
            canWrite = true
            queuePaused = false
            queueCount = 0
        }
        guard detail.summary.id == id else { throw ConvokeError.incompatible }
        try Task.checkCancellation()
        let latest = await client.capabilities
        guard latest.supports(.readChat) else { throw ConvokeError.unsupported(.readChat) }
        func enabled(_ feature: Capability) -> Bool {
            canWrite && caps.supports(feature) && latest.supports(feature)
        }
        let unique = Set(requests.map(\.id)).count == requests.count
        let canSend = enabled(.sendMessage) && detail.canSend && detail.question == nil
        let canAnswer = detail.question.map {
            !$0.answerPending && isRemoteID($0.runId) && $0.questionId.map(isRemoteID) != false
                && !$0.prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        } ?? false
        return Transcript(detail: detail, canSend: canSend,
                          canSteer: management != nil && canSend && enabled(.steer) && detail.canSteer
                              && detail.summary.status == "running" && !queuePaused,
                          canAnswer: management != nil && enabled(.answerQuestion) && canAnswer,
                          stopRunID: enabled(.stopRun) ? detail.stopRunId : nil,
                          approvals: enabled(.resolveApproval) && unique ? requests : [],
                          queueCount: queueCount, queuePaused: queuePaused,
                          model: model, canChangeModel: canChangeModel, canWrite: canWrite)
    }

    private func perform(_ action: Action, in id: String) async {
        do {
            let fresh = try await read(id)
            try Task.checkCancellation()
            guard fresh.permits(action) else {
                notice = "This action is no longer available. Review the latest chat."
                return
            }
        } catch {
            if !Task.isCancelled { notice = "Couldn’t verify this action. Nothing was sent." }
            return
        }

        do {
            switch action {
            case .send(let text, let destination):
                // Fence the intent before dispatch. A matching message in history is not a receipt.
                let intent = SendIntent(text: text, destination: destination)
                uncertain[id] = intent
                switch destination {
                case .file(let name, let data):
                    guard let service = client as? any AttachmentService else { throw DesktopActionError.rejected }
                    try await service.sendAttachment(text, name: name, data: data, chatID: id, operationID: intent.id)
                case .lead:
                    try await client.send(text, chatID: id, operationID: intent.id)
                case .steer:
                    guard let management else { throw DesktopActionError.rejected }
                    try await management.steer(text, chatID: id, operationID: intent.id)
                case .answer(let question):
                    guard let management else { throw DesktopActionError.rejected }
                    try await management.answer(text, chatID: id, question: question, operationID: intent.id)
                }
                clear(intent, in: id)
            case .stop(let run):
                try await client.stop(chatID: id, runID: run)
                try Task.checkCancellation()
                notice = "Desktop accepted the stop request."
            case .decide(let decision, let request):
                try await client.decide(decision, approval: request, chatID: id)
                try Task.checkCancellation()
                notice = "Desktop received your decision."
            }
        } catch {
            switch error {
            case DesktopActionError.rejected, ConvokeError.unsupported, ConvokeError.chatNotFound,
                 ConvokeError.emptyMessage, ConvokeError.tooLong, ConvokeError.staleRun, ConvokeError.staleApproval:
                // Even after navigation a definite rejection makes this draft safe to edit.
                if case .send = action { uncertain[id] = nil }
                if !Task.isCancelled {
                    if case .send(_, .file) = action {
                        notice = "File declined. Check that Convoke Desktop supports phone attachments."
                    } else {
                        notice = "Action declined. Review the latest chat."
                    }
                }
            default:
                guard !Task.isCancelled else { return }
                if case .send = action { return }
                notice = "Couldn’t confirm the result. Check the desktop before trying again."
            }
        }
    }
}
