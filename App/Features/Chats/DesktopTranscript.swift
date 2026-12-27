import ConvokeDomain
import ConvokeRemote
import SwiftUI

struct DesktopTranscript: View {
    @Bindable var session: ChatSession
    let chat: ChatSummary
    @State private var fileRequest: ArtifactRequest?
    @State private var images = ChatImageStore()
    @State private var nearLatest = true
    @State private var latestRequest = 0
    @State private var showingOutbox = false
    @State private var measuredHeight: CGFloat?

    private struct TailPosition: Equatable {
        let viewport: CGFloat
        let visible: Bool
    }
    @State private var positionedTail: Tail?
    let focused: FocusState<Bool>.Binding
    let manage: () -> Void
    let agents: () -> Void
    let jump: MessageJump?
    @State private var highlight: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private enum ScrollTarget: Hashable { case latest }

    private struct Tail: Equatable {
        let messageCount: Int
        let lastMessage: ChatMessage?
        let status: String
        let partial: String?
        let blocks: [ReplyBlock]
        let activity: String?
        let question: ChatQuestion?
        let approvals: [Approval]
        let unconfirmed: UUID?
    }

    private var current: ChatSession.Transcript? {
        guard let current = session.transcript, current.detail.summary.id == chat.id else { return nil }
        return current
    }

    private var title: String { current?.detail.summary.title ?? chat.title }

    private var tail: Tail? {
        guard let current else { return nil }
        let detail = current.detail
        return Tail(messageCount: detail.messages.count, lastMessage: detail.messages.last, status: detail.summary.status,
                    partial: detail.pendingText, blocks: detail.pendingBlocks, activity: detail.pendingUpdate, question: detail.question,
                    approvals: current.approvals, unconfirmed: session.uncertain[chat.id]?.id)
    }

    private var fileService: DesktopBridge? {
        guard let bridge = session.management as? DesktopBridge, bridge.allowsFileDownloads else { return nil }
        return bridge
    }

    var body: some View {
        VStack(spacing: 0) {
            timeline
                .overlay(alignment: .bottom) {
                    if let current, fileRequest == nil {
                        navigationActions(agentCount: current.detail.agents.count)
                            .padding(.bottom, 8)
                    }
                }
            bottomBar
        }
            .background(ConvokeStyle.canvas)
            .onChange(of: session.notice) { _, notice in
                if let notice { AccessibilityNotification.Announcement(notice).post() }
            }
            .alert(session.confirmation?.prompt ?? "", isPresented: Binding(
                get: { session.confirmation != nil },
                set: { if !$0 { session.confirmation = nil } }
            ), presenting: session.confirmation) { action in
                Button(action.label, role: action.role) { session.submit(action, in: chat.id) }
                Button("Cancel", role: .cancel) {}
            } message: { action in
                Text(verbatim: action.summary(for: title))
            }
            .modifier(ChatPolling(session: session, screen: .chat(chat.id)))
            .sheet(isPresented: $showingOutbox) {
                OutboxView(session: session)
            }
            .modifier(ArtifactExporter(session: session, service: fileService, request: $fileRequest))
            .onDisappear { images.clear() }
    }

    private var timeline: some View {
        GeometryReader { viewport in
            let height = viewport.size.height
            ScrollViewReader { scroll in
                ScrollView {
                    VStack(spacing: 0) {
                        VStack(alignment: .leading, spacing: 22) {
                            timelineContent
                            if let intent = session.uncertain[chat.id], !session.busy {
                                deliveryCard(intent)
                            }
                        }
                            .frame(maxWidth: 700)
                            .padding(.horizontal, 20)
                            .padding(.top, 20)
                            .padding(.bottom, current?.detail.agents.isEmpty == false ? 60 : 16)
                            .frame(maxWidth: .infinity)
                            .frame(minHeight: current == nil ? height : 0)
                        Color.clear.frame(height: 1)
                            .id(ScrollTarget.latest)
                            .onGeometryChange(for: TailPosition.self) { marker in
                                let bottom = marker.frame(in: .named("chat-timeline")).maxY
                                return TailPosition(viewport: height, visible: bottom <= height + 80)
                            } action: { position in
                                // The keyboard and expanding composer shrink the viewport without
                                // a user scroll. Keep following only if we were already at the end.
                                let shrinking = measuredHeight.map { $0 > position.viewport } ?? false
                                measuredHeight = position.viewport
                                if shrinking && nearLatest {
                                    scroll.scrollTo(ScrollTarget.latest, anchor: .bottom)
                                } else if position.visible || positionedTail == tail {
                                    nearLatest = position.visible
                                }
                            }
                            .accessibilityHidden(true)
                    }
                }
                .coordinateSpace(name: "chat-timeline")
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: tail, initial: true) { _, tail in
                    guard let tail else { return }
                    let followsLatest = nearLatest || positionedTail == nil
                    positionedTail = tail
                    if followsLatest { scroll.scrollTo(ScrollTarget.latest, anchor: .bottom) }
                }
                .onChange(of: jump) { _, target in
                    guard let target else { return }
                    highlight = target.id
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.24)) {
                        scroll.scrollTo(target.id, anchor: .top)
                    }
                }
                .task(id: jump) {
                    guard jump != nil else { return }
                    do { try await Task.sleep(for: .seconds(2)) } catch { return }
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.25)) { highlight = nil }
                }
                .onChange(of: latestRequest) {
                    nearLatest = true
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) {
                        scroll.scrollTo(ScrollTarget.latest, anchor: .bottom)
                    }
                }
            }
        }
        .disabled(fileRequest != nil)
    }

    @ViewBuilder private var timelineContent: some View {
        if let current {
            conversation(current)
        } else if session.failed {
            VStack(spacing: 14) {
                ChatEmptyState(symbol: "wifi.exclamationmark", title: "Couldn’t update this chat",
                               message: "Convoke is reconnecting to your desktop.")
                Button("Reload") { session.open(.chat(chat.id)) }
                    .buttonStyle(.bordered)
                    .tint(ConvokeStyle.accent)
                    .frame(minHeight: 44)
            }
        } else {
            ProgressView("Loading conversation…")
                .tint(ConvokeStyle.accent)
                .foregroundStyle(ConvokeStyle.muted)
        }
    }

    private func conversation(_ current: ChatSession.Transcript) -> some View {
        let detail = current.detail
        let running = detail.summary.status == "running"
        let hasPartial = detail.pendingText?.isEmpty == false
        let hasActivity = !detail.pendingBlocks.isEmpty || detail.pendingUpdate?.isEmpty == false
        let waitingForDesktop = running && detail.question == nil && current.approvals.isEmpty
        return LazyVStack(alignment: .leading, spacing: 24) {
            if detail.messages.isEmpty && !running && !hasPartial && !hasActivity &&
                detail.question == nil && current.approvals.isEmpty {
                ChatEmptyState(symbol: "bubble.left", title: "No messages yet",
                               message: current.canSend
                               ? "Send a message to pick up on your desktop."
                               : "Messages will appear here as this chat updates.")
                    .padding(.vertical, 32)
            }
            if session.management == nil && !detail.agents.isEmpty {
                agentsCard(detail)
            }
            ForEach(detail.messages) { message in
                TranscriptMessage(message: message) {
                    ForEach(message.artifacts) { item in
                        if let service = fileService, item.isPreviewImage {
                            ChatImagePreview(store: images, bridge: service, chatID: chat.id,
                                             messageID: message.id, item: item) {
                                fileRow(item, in: message)
                            }
                        } else {
                            fileRow(item, in: message)
                        }
                    }
                }
                .background {
                    if highlight == message.id {
                        RoundedRectangle(cornerRadius: 18)
                            .fill(ConvokeStyle.accent.opacity(0.14))
                            .padding(-8)
                            .accessibilityHidden(true)
                    }
                }
                .id(message.id)
            }
            if !detail.pendingBlocks.isEmpty {
                ReplyTimeline(blocks: detail.pendingBlocks).equatable()
            } else {
                if let update = detail.pendingUpdate, !update.isEmpty, update != detail.pendingText {
                    ChatResponseText(source: update).equatable().privacySensitive()
                }
                if let partial = detail.pendingText, !partial.isEmpty {
                    ChatResponseText(source: partial).equatable().privacySensitive()
                }
            }
            if waitingForDesktop && !detail.pendingBlocks.contains(where: { block in
                if case .activity(let actions) = block { return actions.contains(where: \.running) }
                return false
            }) {
                HStack(spacing: 8) {
                    ProgressView()
                        .controlSize(.small)
                        .accessibilityHidden(true)
                    Text(hasPartial ? "Responding…" : "Working…")
                        .font(.subheadline)
                }
                .foregroundStyle(ConvokeStyle.muted)
            }
            ForEach(current.approvals) { approval in
                approvalCard(approval)
            }
            if let question = detail.question {
                questionCard(question, current: current)
            }
        }
    }

    // Floating controls do not resize the scroll viewport when the arrow appears.
    @ViewBuilder private func navigationActions(agentCount: Int) -> some View {
        let showLatest = positionedTail != nil && !nearLatest
        if agentCount > 0 || showLatest {
            HStack(spacing: 8) {
                if agentCount > 0 {
                    Button(action: agents) {
                        Label(agentCount == 1 ? "1 side chat" : "\(agentCount) side chats",
                              systemImage: "bubble.left.and.bubble.right")
                            .font(.footnote.weight(.medium))
                            .padding(.horizontal, 14)
                            .padding(.vertical, 8)
                            .background(.regularMaterial, in: Capsule())
                            .overlay { Capsule().strokeBorder(ConvokeStyle.line) }
                            .frame(minHeight: 44)
                    }
                    .disabled(session.busy)
                }
                if showLatest {
                    Button { latestRequest += 1 } label: {
                        Image(systemName: "arrow.down")
                            .font(.body.weight(.semibold))
                            .frame(width: 44, height: 44)
                            .contentShape(Circle())
                            .modifier(JumpButtonGlass())
                    }
                    .transition(.scale(scale: reduceMotion ? 1 : 0.85).combined(with: .opacity))
                    .accessibilityLabel("Jump to latest message")
                }
            }
            .buttonStyle(.plain)
            .foregroundStyle(ConvokeStyle.text)
            .frame(maxWidth: .infinity)
        }
    }

    private var bottomBar: some View {
        VStack(alignment: .leading, spacing: 7) {
            if fileRequest != nil {
                HStack {
                    ProgressView("Downloading file…")
                    Spacer()
                    Button("Cancel", role: .cancel) { fileRequest = nil }
                        .frame(minWidth: 44, minHeight: 44)
                }
            } else {
                if session.storageWarning {
                    Label("Can’t save drafts. Keep this session open.", systemImage: "exclamationmark.triangle")
                        .font(.footnote).foregroundStyle(ConvokeStyle.attention)
                }
                if let first = session.outbox.items.first(where: { $0.chatID == chat.id }) {
                    Button {
                        focused.wrappedValue = false
                        showingOutbox = true
                    } label: {
                        HStack {
                            Label("Outbox", systemImage: "tray.and.arrow.up")
                            Spacer()
                            switch first.status {
                            case .waiting: Text("Sends on reconnect")
                            case .held: Text("Review required")
                            case .sending: Text("Sending…")
                            case .uncertain: Text("Delivery unconfirmed")
                            }
                            Image(systemName: "chevron.forward").accessibilityHidden(true)
                        }
                        .font(.footnote.weight(.semibold))
                        .frame(minHeight: 44).padding(.horizontal, 12)
                        .background(ConvokeStyle.panel, in: RoundedRectangle(cornerRadius: 13))
                    }
                    .buttonStyle(.plain)
                }
                if session.busy {
                    ProgressView("Updating chat…")
                        .font(.footnote)
                        .padding(.horizontal, 6)
                } else if let notice = session.notice {
                    Text(verbatim: notice)
                        .font(.footnote)
                        .padding(.horizontal, 6)
                }
                if session.offlineComposer(in: chat.id) {
                    OfflineComposer(session: session, chatID: chat.id, focused: focused)
                } else if let current {
                    if session.management != nil, current.queueCount > 0 || current.queuePaused {
                        Button(action: manage) {
                            HStack {
                                Label(current.queuePaused ? "Queue paused" : "\(current.queueCount) queued",
                                      systemImage: current.queuePaused ? "pause.circle" : "tray.full")
                                Spacer()
                                Image(systemName: "chevron.forward")
                                    .accessibilityHidden(true)
                            }
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(ConvokeStyle.muted)
                            .padding(.horizontal, 12)
                            .frame(minHeight: 44)
                            .background(ConvokeStyle.panel, in: RoundedRectangle(cornerRadius: 13))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityHint("Opens queue and chat controls")
                        .disabled(session.busy)
                    }
                    if (current.canSend || current.canAnswer) && session.uncertain[chat.id] == nil {
                        ChatComposer(session: session, current: current, chatID: chat.id,
                                     focused: focused, review: request)
                    } else if let runID = current.stopRunID {
                        Button(role: .destructive) { request(.stop(runID)) } label: {
                            Label("Stop Run", systemImage: "stop.fill")
                                .frame(minHeight: 44)
                        }
                        .buttonStyle(.borderless)
                        .disabled(session.busy)
                    } else if !session.busy && current.approvals.isEmpty && current.detail.question == nil
                                && session.uncertain[chat.id] == nil {
                        Label("Read-only access", systemImage: "lock")
                            .font(.footnote.weight(.medium))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 9)
                    }
                }
            }
        }
        .tint(ConvokeStyle.accent)
        .foregroundStyle(ConvokeStyle.muted)
        .frame(maxWidth: 700)
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity)
        .background(ConvokeStyle.canvas)
    }

    private func fileRow(_ item: ChatArtifact, in message: ChatMessage) -> some View {
        let symbol = item.kind == "folder" ? "folder" : "doc"
        return VStack(alignment: .leading, spacing: 3) {
            Label(item.displayFilename ?? "File", systemImage: symbol)
                .font(.subheadline)
                .foregroundStyle(ConvokeStyle.text)
                .fixedSize(horizontal: false, vertical: true)
            if fileService != nil, let name = item.exportFilename {
                Button {
                    fileRequest = ArtifactRequest(chatID: chat.id, messageID: message.id, item: item)
                } label: {
                    Label("Save to Files", systemImage: "square.and.arrow.down")
                        .font(.footnote.weight(.semibold))
                        .frame(minHeight: 44)
                }
                .buttonStyle(.borderless)
                .tint(ConvokeStyle.accent)
                .accessibilityLabel("Save \(name) to Files")
                .disabled(session.busy)
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 8)
        .background(ConvokeStyle.panel, in: RoundedRectangle(cornerRadius: 11))
        .overlay { RoundedRectangle(cornerRadius: 11).strokeBorder(ConvokeStyle.line).allowsHitTesting(false) }
        .privacySensitive()
    }

    private func agentsCard(_ detail: ChatDetail) -> some View {
        ChatContextCard("Agents", symbol: "person.2", color: ConvokeStyle.muted) {
            ForEach(detail.agents) { agent in
                LabeledContent(agent.name, value: agent.state.replacingOccurrences(of: "_", with: " ").capitalized)
                    .font(.subheadline)
                    .privacySensitive()
            }
        }
    }

    private func approvalCard(_ approval: Approval) -> some View {
        ChatContextCard("Request from \(approval.agent)", symbol: "hand.raised", color: ConvokeStyle.attention) {
            Text(verbatim: approval.title).font(.headline)
            Text(verbatim: approval.details).textSelection(.enabled)
            Text(verbatim: approval.justification).foregroundStyle(ConvokeStyle.muted)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) { approvalActions(approval) }
                VStack(alignment: .leading, spacing: 6) { approvalActions(approval) }
            }
            .buttonStyle(.bordered)
            .disabled(session.busy)
        }
        .privacySensitive()
    }

    @ViewBuilder private func approvalActions(_ approval: Approval) -> some View {
        Button { request(.decide(.allow, approval)) } label: {
            Text("Allow Once").frame(minHeight: 38)
        }
        .tint(ConvokeStyle.accent)
        Button(role: .destructive) { request(.decide(.deny, approval)) } label: {
            Text("Deny").frame(minHeight: 38)
        }
    }

    private func questionCard(_ question: ChatQuestion, current: ChatSession.Transcript) -> some View {
        ChatContextCard("Desktop question", symbol: "questionmark.bubble", color: ConvokeStyle.accent) {
            Text(verbatim: question.prompt).textSelection(.enabled)
            if let service = fileService, !question.answerPending {
                ForEach(question.artifacts.filter(\.isPreviewImage)) { item in
                    ChatImagePreview(store: images, bridge: service, chatID: chat.id,
                                     messageID: nil, item: item) { EmptyView() }
                }
            }
            if question.answerPending {
                Text("Desktop is processing an answer.").foregroundStyle(ConvokeStyle.muted)
            } else if current.canAnswer {
                ForEach(question.options.indices, id: \.self) { index in
                    let option = question.options[index]
                    Button {
                        session.edit(option, in: chat.id, answering: question)
                        focused.wrappedValue = true
                    } label: {
                        HStack(spacing: 10) {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(verbatim: option).font(.subheadline.weight(.medium))
                                if index == question.recommended {
                                    Text("Recommended").font(.caption).foregroundStyle(ConvokeStyle.accent)
                                }
                            }
                            Spacer(minLength: 0)
                            Image(systemName: "arrow.up.left")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(ConvokeStyle.muted)
                                .accessibilityHidden(true)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .frame(minHeight: 44)
                        .background(ConvokeStyle.raised, in: RoundedRectangle(cornerRadius: 10))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Fills the answer field for review.")
                    .disabled(session.busy || session.uncertain[chat.id] != nil)
                }
            } else {
                Text("Answer on your desktop.").foregroundStyle(ConvokeStyle.muted)
            }
        }
        .privacySensitive()
    }

    private func deliveryCard(_ intent: ChatSession.SendIntent) -> some View {
        ChatContextCard("Delivery unconfirmed", symbol: "exclamationmark.circle", color: ConvokeStyle.attention) {
            Text("Check this conversation on your desktop. Convoke won’t resend the message automatically.")
                .font(.subheadline)
                .foregroundStyle(ConvokeStyle.muted)
            if case .file(let name, _) = intent.destination {
                Label(name, systemImage: "paperclip")
            }
            if !intent.text.isEmpty {
                Text(verbatim: intent.text).textSelection(.enabled)
            }
            Button { session.startNewMessage(in: chat.id) } label: {
                Text("Start New Message").frame(minHeight: 38)
            }
            .buttonStyle(.bordered)
            .tint(ConvokeStyle.accent)
        }
        .privacySensitive()
    }

    private func request(_ action: ChatSession.Action) {
        guard let current, !session.busy, current.permits(action) else { return }
        focused.wrappedValue = false
        switch action {
        case .send(_, .file), .stop, .decide:
            session.confirmation = action
        case .send:
            session.submit(action, in: chat.id)
        }
    }
}

private struct ChatContextCard<Content: View>: View {
    let title: LocalizedStringKey
    let symbol: String
    let color: Color
    let content: Content

    init(_ title: LocalizedStringKey, symbol: String, color: Color, @ViewBuilder content: () -> Content) {
        self.title = title
        self.symbol = symbol
        self.color = color
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label(title, systemImage: symbol)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(color)
                .accessibilityAddTraits(.isHeader)
            content
        }
        .foregroundStyle(ConvokeStyle.text)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(ConvokeStyle.panel, in: RoundedRectangle(cornerRadius: 16))
        .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(ConvokeStyle.line).allowsHitTesting(false) }
    }
}
