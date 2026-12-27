import ConvokeDomain
import ConvokeRemote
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
    var hasUnsent: Bool { outboxCount > 0 || !uncertain.isEmpty || drafts.keys.contains { hasDraft($0) } }

    func hasDraft(_ id: String) -> Bool {
        if hasPending(in: id) { return true }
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

    private let outboxDevice: UUID?
    let allowOffline: Bool
    @ObservationIgnored private var outboxChats: [String: ChatSummary]
    private(set) var outbox = PhoneOutbox()
    private(set) var offlineChat: String?
    private(set) var storageWarning = false
    private var checkingOutbox = false
    @ObservationIgnored private var loaded = false
    @ObservationIgnored private var storage: OutboxDisk?
    @ObservationIgnored private var shelf: NewChatDraft?
    @ObservationIgnored private var saving: Task<Void, Never>?

    init(client: any ConvokeClient & ApprovalService, directory: WorkspaceState? = nil,
         outboxDevice: UUID? = nil, allowOffline: Bool = false,
         onExpired: @escaping @MainActor () -> Void) {
        self.client = client
        self.outboxDevice = outboxDevice
        self.allowOffline = allowOffline
        self.outboxChats = Dictionary((directory?.chats ?? []).map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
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
            saveLater()
        }
    }

    func attachment(in id: String) -> Attachment? { drafts[id]?.attachment }

    func setAttachment(_ attachment: Attachment?, in id: String) {
        guard screen == .chat(id), !busy, uncertain[id] == nil, transcript?.canSend == true, supportsFiles else { return }
        if let attachment {
            guard (1...AttachmentLimits.maxBytes).contains(attachment.data.count) else { return }
        }
        drafts[id, default: Drafts()].attachment = attachment
        saveLater()
    }

    func open(_ target: Screen) {
        pausedWhileSuspended = false
        if suspendedChat != nil && target == screen { return }
        if screen != target { notice = nil }
        screen = target
        transcript = nil
        confirmation = nil
        failed = false
        offlineChat = nil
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
        outboxChats = Dictionary(rows.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        directoryFailed = false
    }

    func submit(_ action: Action, in id: String) {
        guard screen == .chat(id), !busy, transcript?.permits(action) == true else { return }
        if case .send(let text, let destination) = action {
            guard draft(in: id, answering: destination.question) == text, uncertain[id] == nil else { return }
            if hasPending(in: id), destination.question == nil {
                notice = "Review earlier messages in Outbox first."
                return
            }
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
        defer { saveNow() }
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
                // A queued preflight can be between calls on this single-flight bridge.
                // Yield to it before issuing an unrelated user action.
                while checkingOutbox {
                    do { try await Task.sleep(for: .milliseconds(80)) } catch { return }
                }
                await perform(action, in: id)
            }
            var backoff = 7
            while !Task.isCancelled {
                if checkingOutbox {
                    do { try await Task.sleep(for: .seconds(1)) } catch { return }
                    continue
                }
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
                    offlineChat = nil
                    backoff = 7
                } catch {
                    guard !Task.isCancelled else { return }
                    offlineChat = nil
                    if case .chat(let id) = target, isConnectionLoss(error) {
                        offlineChat = id
                    }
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
        outboxChats[id] = detail.summary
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
            guard !Task.isCancelled else { return }
            if case .send(let text, .lead) = action, isConnectionLoss(error),
               queueOffline(text, in: id, beforeDispatch: true) {
                notice = "In Outbox. Sending when this connection returns."
            } else {
                notice = "Couldn’t verify this action. Nothing was sent."
            }
            return
        }

        do {
            switch action {
            case .send(let text, let destination):
                // Fence the intent before dispatch. A matching message in history is not a receipt.
                let intent = SendIntent(text: text, destination: destination)
                uncertain[id] = intent
                saveNow()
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
                if case .send = action { uncertain[id] = nil; saveLater() }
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

extension ChatSession {
    var outboxCount: Int { outbox.items.count }

    func hasPending(in id: String) -> Bool {
        outbox.items.contains { $0.chatID == id }
    }

    func outboxTitle(_ id: String) -> String {
        if let current = transcript?.detail.summary, current.id == id { return current.title }
        return outboxChats[id]?.title ?? "Shared chat"
    }

    func restoreDrafts(_ shelf: NewChatDraft) {
        guard allowOffline, !loaded, let outboxDevice else { return }
        loaded = true
        let disk = OutboxDisk(device: outboxDevice) { [weak self] in self?.saveNow() }
        do {
            let contents = try disk.load()
            let authorized = Set(outboxChats.keys)
            if let data = contents.newChats, canCreateChat { try shelf.restore(from: data) }
            outbox = contents.queue
            outbox.restore(allowed: authorized)
            for (chatID, text) in contents.messages where authorized.contains(chatID) {
                drafts[chatID, default: Drafts()].message = text
            }
            self.shelf = shelf
            storage = disk
            shelf.persist = { [weak self] immediate in
                if immediate { self?.saveNow() } else { self?.saveLater() }
            }
        } catch {
            // Never overwrite an inaccessible backup with an empty snapshot.
            storageWarning = true
        }
    }

    private func saveLater() {
        guard storage != nil else { return }
        saving?.cancel()
        saving = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(400)) } catch { return }
            self?.saveNow()
        }
    }

    @discardableResult
    func saveNow() -> Bool {
        saving?.cancel()
        saving = nil
        guard let storage else { return outboxDevice == nil }
        do {
            var text = [String: String]()
            for (id, draft) in drafts where !draft.message.isEmpty && draft.attachment == nil
                && draft.message.utf16.count <= 20_000 && uncertain[id] == nil {
                text[id] = draft.message
            }
            try storage.write(.init(queue: outbox, messages: text, newChats: try shelf?.backup()))
            storageWarning = false
            return true
        } catch {
            storageWarning = true
            return false
        }
    }

    private func isConnectionLoss(_ error: Error) -> Bool {
        switch error as? DesktopConnectionError {
        case .offline, .timeout, .interrupted, .relayUnavailable: return true
        default: return false
        }
    }

    func offlineComposer(in id: String) -> Bool {
        allowOffline && screen == .chat(id) && offlineChat == id && uncertain[id] == nil
            && attachment(in: id) == nil && outboxChats[id] != nil
    }

    func editOffline(_ text: String, in id: String) {
        guard offlineComposer(in: id), !busy else { return }
        drafts[id, default: Drafts()].message = text
        saveLater()
    }

    @discardableResult
    func queueOffline(_ text: String, in id: String, beforeDispatch: Bool = false) -> Bool {
        guard allowOffline, screen == .chat(id), draft(in: id) == text, uncertain[id] == nil,
              attachment(in: id) == nil, offlineComposer(in: id) || (beforeDispatch && transcript?.canSend == true)
        else { return false }
        let previous = outbox
        guard outbox.enqueue(text, chatID: id) else { return false }
        drafts[id]?.message = ""
        guard saveNow() else {
            outbox = previous
            drafts[id]?.message = text
            return false
        }
        return true
    }

    func changeOutbox(_ item: PhoneOutbox.Item, resume: Bool) {
        guard outbox.items.contains(item), item.status != .sending,
              !resume || item.status == .held else { return }
        let previous = outbox
        if outbox.update(item.id, to: resume ? .waiting : nil), !saveNow() { outbox = previous }
    }

    /// Drain only from the original interactive session while it is foreground.
    /// Preflight reads may be retried, the first write crosses a durable fence.
    func drainOutbox(active: @MainActor () -> Bool) async {
        guard allowOffline, active(), !busy, !checkingOutbox, suspendedChat == nil,
              confirmation == nil, let item = outbox.next(excluding: Set(uncertain.keys)) else { return }
        checkingOutbox = true
        defer { checkingOutbox = false }
        let fresh: Transcript
        do {
            fresh = try await read(item.chatID)
        } catch {
            guard !Task.isCancelled, active(), outbox.items.contains(item) else { return }
            if isConnectionLoss(error) { return }
            switch error as? DesktopConnectionError {
            case .busy, .rateLimited: return
            default: break
            }
            outbox.update(item.id, to: .held)
            saveNow()
            return
        }
        guard !Task.isCancelled, active(), !busy, suspendedChat == nil, confirmation == nil,
              uncertain[item.chatID] == nil, outbox.items.contains(item) else { return }
        guard outbox.isCurrent(item), fresh.permits(.send(item.text)), !fresh.queuePaused,
              fresh.approvals.isEmpty else {
            outbox.update(item.id, to: .held)
            saveNow()
            return
        }
        guard outbox.update(item.id, to: .sending) else { return }
        guard saveNow() else {
            outbox.update(item.id, to: .held)
            return
        }
        do {
            try await client.send(item.text, chatID: item.chatID, operationID: item.id)
            outbox.update(item.id, to: nil)
        } catch {
            switch error {
            case DesktopActionError.rejected, ConvokeError.unsupported, ConvokeError.chatNotFound,
                 ConvokeError.emptyMessage, ConvokeError.tooLong, DesktopConnectionError.busy:
                outbox.update(item.id, to: .held)
            default:
                // A lost acknowledgement can mean the desktop already accepted it.
                outbox.update(item.id, to: .uncertain)
            }
        }
        saveNow()
    }
}
