import SwiftUI
import ConvokeDomain
import ConvokeRemote

struct DesktopChats: View {
    @State private var session: ChatSession

    init(client: any ConvokeClient & ApprovalService, onExpired: @escaping @MainActor () -> Void) {
        _session = State(initialValue: ChatSession(client: client, onExpired: onExpired))
    }

    var body: some View {
        List {
            if let sections = session.sections {
                if sections.isEmpty {
                    ContentUnavailableView("No shared chats", systemImage: "bubble.left")
                }
                ForEach(sections) { section in
                    Section {
                        ForEach(section.chats) { chat in
                            NavigationLink {
                                DesktopTranscript(session: session, chat: chat)
                                    .id(chat.id)
                            } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: chat.status == "running" ? "waveform" : "text.bubble")
                                        .foregroundStyle(chat.status == "running" ? Color.teal : Color.indigo)
                                        .frame(width: 38, height: 38)
                                        .background(.quaternary, in: RoundedRectangle(cornerRadius: 12))
                                        .accessibilityHidden(true)
                                    VStack(alignment: .leading, spacing: 4) {
                                    Text(chat.title).font(.headline).privacySensitive()
                                    Text(chat.status.replacingOccurrences(of: "_", with: " "))
                                        .font(.caption).foregroundStyle(.secondary)
                                    if session.uncertain[chat.id] != nil && !session.busy {
                                        Label("Check message delivery", systemImage: "exclamationmark.circle")
                                            .font(.caption)
                                    }
                                }
                                }.padding(.vertical, 4)
                            }
                        }
                    } header: {
                        if let project = section.project {
                            Label(project.name, systemImage: "folder")
                        } else {
                            Text("Shared chats")
                        }
                    }
                }
                Text("Open a chat to see its agents and available actions.")
                    .font(.footnote).foregroundStyle(.secondary)
            } else if session.failed {
                Text("Couldn’t load chats. Reconnecting…")
                Button("Try Again") { session.open(.list) }
            } else {
                ProgressView("Loading chats…")
            }
        }
        .navigationTitle("Desktop chats")
        .modifier(ChatPolling(session: session, screen: .list))
    }
}

private struct ChatPolling: ViewModifier {
    let session: ChatSession
    let screen: ChatSession.Screen
    @Environment(\.scenePhase) private var phase

    func body(content: Content) -> some View {
        content
            .task(id: phase) {
                guard !Task.isCancelled else { return }
                if phase == .active { session.open(screen) }
                else { session.pause(screen) }
            }
            .onDisappear { session.pause(screen) }
    }
}

private struct DesktopTranscript: View {
    @Bindable var session: ChatSession
    let chat: ChatSummary
    @State private var fileRequest: ArtifactRequest?

    private var fileService: (any ArtifactService)? {
        guard let bridge = session.management as? DesktopBridge, bridge.allowsFileDownloads else { return nil }
        return bridge
    }

    var body: some View {
        List {
            if let intent = session.uncertain[chat.id], !session.busy {
                Section("Delivery unconfirmed") {
                    Text("Check the conversation on your desktop. This message won’t be sent again automatically.")
                    if case .file(let name, _) = intent.destination {
                        Text(verbatim: name).privacySensitive()
                    }
                    Text(intent.text).textSelection(.enabled).privacySensitive()
                    Button("Start New Message") { session.startNewMessage(in: chat.id) }
                }
            }
            if session.failed {
                Text("Couldn’t update this chat. Reconnecting…")
                Button("Reload") { session.open(.chat(chat.id)) }
            } else if let current = session.transcript, current.detail.summary.id == chat.id {
                conversation(current)
            } else {
                ProgressView("Loading conversation…")
            }
        }
        .disabled(fileRequest != nil)
        .navigationTitle(session.failed ? "Chat" : title)
        .safeAreaInset(edge: .bottom) {
            VStack {
                if fileRequest != nil {
                    HStack {
                        ProgressView("Downloading file…")
                        Button("Cancel", role: .cancel) { fileRequest = nil }
                            .frame(minWidth: 44, minHeight: 44)
                    }
                } else if session.busy {
                    ProgressView("Updating chat…")
                } else if let notice = session.notice {
                    Text(notice).font(.footnote)
                }
                if fileRequest == nil, let current = session.transcript, current.detail.summary.id == chat.id,
                   current.canSend || current.canAnswer, session.uncertain[chat.id] == nil {
                    composer(current)
                }
            }
            .background(.bar)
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

    private var title: String {
        guard let detail = session.transcript?.detail, detail.summary.id == chat.id else { return chat.title }
        return detail.summary.title
    }

    @ViewBuilder private func conversation(_ current: ChatSession.Transcript) -> some View {
        let detail = current.detail
        LabeledContent("Status", value: detail.summary.status.replacingOccurrences(of: "_", with: " "))
        if let question = detail.question {
            Section("Desktop question") {
                Text(verbatim: question.prompt).textSelection(.enabled)
                if question.answerPending {
                    Text("Desktop is processing an answer.")
                } else if current.canAnswer {
                    ForEach(question.options.indices, id: \.self) { index in
                        let option = question.options[index]
                        Button {
                            session.edit(option, in: chat.id, answering: question)
                        } label: {
                            VStack(alignment: .leading) {
                                Text(verbatim: option)
                                if index == question.recommended { Text("Recommended").font(.caption) }
                            }
                        }
                        .accessibilityHint("Fills the answer field for review.")
                        .disabled(session.busy || session.uncertain[chat.id] != nil)
                    }
                    if !question.options.isEmpty {
                        Text("Choose an option or type an answer. Review it before sending.").font(.footnote)
                    }
                } else {
                    Text("Answer on your desktop.")
                }
            }
            .privacySensitive()
        }
        if !detail.agents.isEmpty {
            Section("Agents") {
                ForEach(detail.agents) { agent in
                    LabeledContent(agent.name, value: agent.state)
                }
            }
        }
        ForEach(current.approvals) { approval in
            Section("Request from \(approval.agent)") {
                Text(approval.title).font(.headline)
                Text(approval.details).textSelection(.enabled)
                Text(approval.justification)
                Button("Allow Once") { request(.decide(.allow, approval)) }
                Button("Deny", role: .destructive) { request(.decide(.deny, approval)) }
            }
            .privacySensitive()
            .disabled(session.busy)
        }
        if let run = current.stopRunID {
            Button("Stop Run", role: .destructive) {
                request(.stop(run))
            }
            .disabled(session.busy)
        }
        let readOnly = !current.canSend && !current.canAnswer && current.stopRunID == nil && current.approvals.isEmpty
        Section(readOnly ? "Read only" : "Conversation") {
            if detail.messages.isEmpty && detail.pendingText == nil {
                Text("No messages yet").foregroundStyle(.secondary)
            }
            ForEach(detail.messages) { message in
                VStack(alignment: .leading) {
                    Text(message.role == .user ? "You" : "Assistant").font(.caption).foregroundStyle(.secondary)
                    Text(verbatim: message.text).textSelection(.enabled)
                    if !message.fileNames.isEmpty { Text(verbatim: message.fileNames.joined(separator: ", ")) }
                }
                .accessibilityElement(children: .combine)
                .privacySensitive()
                ForEach(message.artifacts) { item in
                    fileRow(item, in: message)
                }
            }
            if let update = detail.pendingUpdate, !update.isEmpty {
                Text(verbatim: update).font(.footnote).privacySensitive()
            }
            if let partial = detail.pendingText, !partial.isEmpty {
                VStack(alignment: .leading) {
                    Text("Assistant · In progress").font(.caption)
                    Text(verbatim: partial).textSelection(.enabled)
                }
                .accessibilityElement(children: .combine)
                .privacySensitive()
            }
        }
    }

    private func fileRow(_ item: ChatArtifact, in message: ChatMessage) -> some View {
        VStack(alignment: .leading) {
            Label(item.displayFilename ?? "File", systemImage: item.kind == "folder" ? "folder" : "doc")
            if fileService != nil, let name = item.exportFilename {
                Button {
                    fileRequest = ArtifactRequest(chatID: chat.id, messageID: message.id, item: item)
                } label: {
                    Label("Save to Files", systemImage: "square.and.arrow.down")
                        .frame(minHeight: 44)
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("Save \(name) to Files")
                .disabled(session.busy)
            }
        }
        .privacySensitive()
    }

    private func composer(_ current: ChatSession.Transcript) -> some View {
        let question = current.detail.question
        let draft = Binding(
            get: { session.draft(in: chat.id, answering: question) },
            set: { session.edit($0, in: chat.id, answering: question) }
        )
        let send = ChatSession.Action.send(draft.wrappedValue, to: question.map(ChatSession.Destination.answer) ?? .lead)
        return VStack(alignment: .leading) {
            if draft.wrappedValue.utf16.count > 20_000 {
                Text("Message too long. Shorten it to send.").font(.footnote)
            }
            HStack {
                if current.canSend && session.supportsFiles && question == nil {
                    SendFileButton(text: draft.wrappedValue, review: request)
                }
                TextField(question != nil ? "Your answer" : "Message",
                          text: draft, axis: .vertical)
                    .lineLimit(1...5).textFieldStyle(.roundedBorder)
                    .privacySensitive()
                Button(send.label) { request(send) }
                    .frame(minWidth: 44, minHeight: 44)
                    .disabled(!current.permits(send))
                if current.canSteer {
                    let steer = ChatSession.Action.send(draft.wrappedValue, to: .steer(runID: current.detail.stopRunId))
                    Button(steer.label) { request(steer) }
                        .frame(minWidth: 44, minHeight: 44)
                        .disabled(!current.permits(steer))
                }
            }
        }
        .padding(.horizontal)
        .disabled(session.busy)
    }

    private func request(_ action: ChatSession.Action) {
        session.confirmation = action
    }
}

private extension ChatSession.Action {
    var label: String {
        switch self {
        case .send(_, .answer): "Answer"
        case .send(_, .steer): "Steer"
        case .send(_, .file): "Send File"
        case .send(_, .lead): "Send"
        case .stop: "Stop Run"
        case .decide(let decision, _): decision == .allow ? "Allow Once" : "Deny"
        }
    }

    var role: ButtonRole? {
        if case .send = self { return nil }
        return .destructive
    }

    var prompt: String {
        switch self {
        case .send(_, .answer): "Send this answer?"
        case .send(_, .steer): "Steer the active run?"
        case .send(_, .file): "Send this file to desktop?"
        case .send(_, .lead): "Send to desktop?"
        case .stop: "Stop this run?"
        case .decide(let decision, _): decision == .allow ? "Allow this request once?" : "Deny this request?"
        }
    }

    func summary(for title: String) -> String {
        switch self {
        case .send(let text, .answer(let question)):
            "\(question.prompt)\n\nYour answer\n\(text)\n\nThis may resume paid work in “\(title)”."
        case .send(_, .steer):
            "Desktop may queue this message if steering is unavailable. Work in “\(title)” may use paid credits."
        case .send(let text, .file(let name, let data)):
            "\(name) (\(data.count) bytes)\n\n\(text)\n\nConvoke Desktop 1.0.15 or later can share this file with the provider for “\(title)”. This may use paid credits."
        case .send(_, .lead): "Sending to “\(title)” may start paid work on your desktop."
        case .stop: "This interrupts the current run in “\(title)”."
        case .decide(_, let approval): "\(approval.agent) · \(approval.title)\n\n\(approval.details)\n\n\(approval.justification)"
        }
    }
}
