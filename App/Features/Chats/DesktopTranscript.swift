import ConvokeDomain
import ConvokeRemote
import SwiftUI

struct DesktopTranscript: View {
    @Bindable var session: ChatSession
    let chat: ChatSummary
    @State private var fileRequest: ArtifactRequest?
    @State private var nearLatest = true
    @State private var positioned = false
    @State private var positionedTail: Tail?
    @State private var showingManagement = false
    @State private var composerFocused = false
    @StateObject private var speech = ReplySpeech()
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private enum ScrollTarget: Hashable { case latest }

    private struct Tail: Equatable {
        let messageCount: Int
        let lastMessage: ChatMessage?
        let partial: String?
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
        return Tail(messageCount: detail.messages.count, lastMessage: detail.messages.last,
                    partial: detail.pendingText, activity: detail.pendingUpdate, question: detail.question,
                    approvals: current.approvals, unconfirmed: session.uncertain[chat.id]?.id)
    }

    private var fileService: (any ArtifactService)? {
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.arguments.contains("-ChatFixture") { return ChatFixture() }
        #endif
        guard let bridge = session.management as? DesktopBridge, bridge.allowsFileDownloads else { return nil }
        return bridge
    }

    var body: some View {
        timeline
            .background(ConvokeStyle.canvas.ignoresSafeArea())
            .safeAreaInset(edge: .bottom, spacing: 0) { bottomBar }
            .onDisappear { speech.stop() }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(ConvokeStyle.canvas, for: .navigationBar)
            .toolbarBackground(.visible, for: .navigationBar)
            .toolbar(.hidden, for: .tabBar)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    VStack(spacing: 2) {
                        Text(verbatim: title)
                            .font(.headline)
                            .foregroundStyle(ConvokeStyle.text)
                            .lineLimit(1)
                            .privacySensitive()
                        if let current {
                            let status = ChatActivity(current.detail.summary.status)
                            Label(status.title, systemImage: status.symbol)
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(status.color)
                                .lineLimit(1)
                        }
                    }
                    .accessibilityElement(children: .combine)
                }
                if session.management != nil, current != nil {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button { showingManagement = true } label: {
                            Image(systemName: "ellipsis.circle")
                                .font(.body.weight(.medium))
                                .frame(minWidth: 44, minHeight: 44)
                        }
                        .accessibilityLabel("Chat details")
                        .disabled(session.busy || fileRequest != nil)
                    }
                }
            }
            .navigationDestination(isPresented: $showingManagement) {
                if let management = session.management {
                    ChatManagementView(client: management, chatID: chat.id, onExpired: session.onExpired)
                }
            }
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
            .modifier(ArtifactExporter(session: session, service: fileService, request: $fileRequest))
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
                            .padding(.bottom, 16)
                            .frame(maxWidth: .infinity)
                            .frame(minHeight: current == nil ? height : 0)
                        Color.clear.frame(height: 1)
                            .id(ScrollTarget.latest)
                            .onGeometryChange(for: Bool.self) { marker in
                                marker.frame(in: .named("chat-timeline")).maxY <= height + 80
                            } action: { visible in
                                if visible || positionedTail == tail { nearLatest = visible }
                            }
                            .accessibilityHidden(true)
                    }
                }
                .modifier(TranscriptAnchor())
                .coordinateSpace(name: "chat-timeline")
                .task(id: current != nil) {
                    guard current != nil, !positioned else { return }
                    // The first focus changes the viewport after the transcript arrives.
                    try? await Task.sleep(for: .milliseconds(450))
                    guard !Task.isCancelled else { return }
                    scroll.scrollTo(ScrollTarget.latest, anchor: .bottom)
                    positioned = true
                }
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: tail, initial: true) { _, tail in
                    guard let tail else { return }
                    let followsLatest = nearLatest || positionedTail == nil
                    if positionedTail == nil, let current, current.canSend || current.canAnswer {
                        composerFocused = true
                    }
                    positionedTail = tail
                    if followsLatest { scroll.scrollTo(ScrollTarget.latest, anchor: .bottom) }
                }
                .onChange(of: height) { previous, resized in
                    if resized < previous && nearLatest {
                        scroll.scrollTo(ScrollTarget.latest, anchor: .bottom)
                    }
                }
                .overlay(alignment: .bottomTrailing) {
                    if positionedTail != nil && !nearLatest && current != nil {
                        Button {
                            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) {
                                scroll.scrollTo(ScrollTarget.latest, anchor: .bottom)
                            }
                        } label: {
                            Image(systemName: "arrow.down")
                                .font(.body.weight(.semibold))
                                .foregroundStyle(ConvokeStyle.text)
                                .frame(width: 44, height: 44)
                                .background(ConvokeStyle.raised, in: Circle())
                                .overlay { Circle().strokeBorder(ConvokeStyle.line) }
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Jump to latest message")
                        .padding(.trailing, 18)
                        .padding(.bottom, 10)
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
        return LazyVStack(alignment: .leading, spacing: 24) {
            if detail.messages.isEmpty && detail.pendingText?.isEmpty != false {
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
                TranscriptMessage(message: message, bridge: session.management as? DesktopBridge) {
                    ForEach(message.artifacts) { item in
                        if item.kind == "image", item.exportFilename != nil, let fileService {
                            ChatImage(request: ArtifactRequest(chatID: chat.id, messageID: message.id, item: item),
                                      service: fileService, session: session, outgoing: message.role == .user)
                                .id(item.id)
                        } else {
                            fileRow(item, in: message)
                        }
                    }
                }
                if message.role == .assistant && !message.text.isEmpty {
                    ReplyActions(id: message.id, text: message.text, timestamp: message.createdAt ?? message.turn?.finishedAt, speech: speech)
                }
            }
            if let update = detail.pendingUpdate, !update.isEmpty {
                Label(update, systemImage: "waveform")
                    .font(.footnote)
                    .foregroundStyle(ConvokeStyle.muted)
                    .privacySensitive()
            }
            if let partial = detail.pendingText, !partial.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    ReplyHeader(turn: detail.liveTurn)
                    Text(verbatim: partial)
                        .font(.body)
                        .lineSpacing(3)
                        .textSelection(.enabled)
                }
                .foregroundStyle(ConvokeStyle.text)
                .privacySensitive()
            }
            ForEach(current.approvals) { approval in
                approvalCard(approval)
            }
            if let question = detail.question {
                questionCard(question, current: current)
            }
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
                if session.busy {
                    ProgressView("Updating chat…")
                        .font(.footnote)
                        .padding(.horizontal, 6)
                } else if let notice = session.notice {
                    Text(verbatim: notice)
                        .font(.footnote)
                        .padding(.horizontal, 6)
                }
                if let current {
                    if session.management != nil, current.queueCount > 0 || current.queuePaused {
                        Button { showingManagement = true } label: {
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
                                     focused: $composerFocused, review: request)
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
            if question.answerPending {
                Text("Desktop is processing an answer.").foregroundStyle(ConvokeStyle.muted)
            } else if current.canAnswer {
                ForEach(question.options.indices, id: \.self) { index in
                    let option = question.options[index]
                    Button {
                        session.edit(option, in: chat.id, answering: question)
                        composerFocused = true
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
        composerFocused = false
        session.confirmation = action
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

private struct TranscriptAnchor: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 18, *) {
            content.defaultScrollAnchor(.bottom).defaultScrollAnchor(.top, for: .alignment)
        } else {
            content.defaultScrollAnchor(.bottom)
        }
    }
}
