import ConvokeDomain
import SwiftUI

struct ChatComposer: View {
    let session: ChatSession
    let current: ChatSession.Transcript
    let chatID: String
    let focused: FocusState<Bool>.Binding
    let review: (ChatSession.Action) -> Void

    @AppStorage("convoke.followUp") private var followUp = "queue"
    @State private var importing = false
    @Environment(\.chatShortcuts) private var shortcuts
    @State private var suggesting = false
    @State private var attachmentSources = false
    @State private var requestedSettings: ComposerModelControls.SettingsSheet?
    @Environment(\.chatCovered) private var chatCovered
    @State private var dictation = ComposerDictation()
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var question: ChatQuestion? { current.detail.question }

    private var draft: Binding<String> {
        Binding(
            get: { session.draft(in: chatID, answering: question) },
            set: { session.edit($0, in: chatID, answering: question) }
        )
    }

    private var textInput: Binding<String> {
        Binding(get: { draft.wrappedValue }, set: { text in
            if draft.wrappedValue.isEmpty {
                suggesting = question == nil && attachment == nil && text == "/"
            }
            draft.wrappedValue = text
        })
    }

    private var suggestions: [ComposerShortcut] {
        guard suggesting, focused.wrappedValue, question == nil, attachment == nil, current.canSend,
              !session.busy, !chatCovered, !importing, dictation.isIdle else { return [] }
        let text = draft.wrappedValue
        guard text.first == "/", text.utf8.count <= 12 else { return [] }
        let prefix = text.dropFirst().lowercased()
        var matches: [ComposerShortcut] = []
        func add(_ id: String, _ symbol: String, _ label: LocalizedStringKey, _ action: (@MainActor () -> Void)?) {
            if let action, id.hasPrefix(prefix) {
                matches.append(ComposerShortcut(id: id, symbol: symbol, label: label, open: action))
            }
        }
        add("commands", "terminal", "View command history", shortcuts.commands)
        add("files", "folder", "View chat files", shortcuts.files)
        if !current.detail.messages.isEmpty {
            add("find", "magnifyingglass", "Find in chat", shortcuts.find)
        }
        if session.management != nil {
            if current.canChangeModel {
                add("model", "cpu", "Choose model") { requestedSettings = .model }
            }
            add("access", "shield.lefthalf.filled", "Review computer access") { requestedSettings = .permissions }
            add("agents", "person.2", "View subagents", shortcuts.agents)
            add("queue", "list.bullet", "Chat details and queue", shortcuts.manage)
        }
        if canAttach {
            add("attach", "paperclip", "Add attachment") { attachmentSources = true }
        }
        add("dictate", "mic", "Dictate message", startDictation)
        return matches
    }

    private var attachment: ChatSession.Attachment? {
        question == nil ? session.attachment(in: chatID) : nil
    }

    private var canAttach: Bool {
        current.canSend && session.supportsFiles && question == nil && attachment == nil
    }

    private var canEdit: Bool { question == nil ? current.canSend : current.canAnswer }
    private var isSteering: Bool { followUp == "steer" && current.canSteer && attachment == nil }
    private var hasContent: Bool { !draft.wrappedValue.isEmpty || attachment != nil }
    private var isExpanded: Bool { focused.wrappedValue || hasContent || typeSize.isAccessibilitySize }
    private var canSubmit: Bool {
        !importing && current.permits(send) && !session.busy && dictation.isIdle
            && (question != nil || !session.hasPending(in: chatID))
    }
    private var showsPrimaryAction: Bool { hasContent || current.stopRunID != nil }
    private var yellow: Color { Color(red: 1, green: 0.79, blue: 0.08) }

    private var placeholder: LocalizedStringKey {
        return question == nil ? "Follow up" : "Write your answer"
    }

    private var send: ChatSession.Action {
        let destination: ChatSession.Destination
        if let question {
            destination = .answer(question)
        } else if let attachment {
            destination = .file(name: attachment.name, data: attachment.data)
        } else if isSteering {
            destination = .steer(runID: current.detail.stopRunId)
        } else {
            destination = .lead
        }
        return .send(draft.wrappedValue, to: destination)
    }

    private var sendLabel: LocalizedStringKey {
        if question != nil { return "Send answer" }
        if isSteering { return "Steer current run" }
        if attachment != nil { return "Send attachment" }
        if current.detail.summary.status == "running" || current.queuePaused { return "Queue message" }
        return "Send message"
    }

    var body: some View {
        let layout = isExpanded ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2)) : AnyLayout(ZStackLayout(alignment: .center))
        let shape = RoundedRectangle(cornerRadius: isExpanded ? 24 : 28)

        let matches = suggestions
        let text = draft.wrappedValue
        VStack(alignment: .leading, spacing: 2) {
            if !matches.isEmpty {
                ComposerShortcuts(suggestions: matches, select: { shortcut in
                    guard draft.wrappedValue == text, session.transcript == current,
                          suggestions.contains(where: { $0.id == shortcut.id }) else { return }
                    draft.wrappedValue = ""
                    guard draft.wrappedValue.isEmpty else { return }
                    suggesting = false
                    shortcut.open()
                }, dismiss: { suggesting = false })
            }
            if let attachment {
                ComposerAttachmentPreview(attachment: attachment) {
                    session.setAttachment(nil, in: chatID)
                }
            }
            ComposerDictationStatus(dictation: dictation)
            layout {
                TextField(placeholder, text: textInput,
                          prompt: Text(placeholder).foregroundColor(ConvokeStyle.muted), axis: .vertical)
                    .font(.body)
                    .textFieldStyle(.plain)
                    .lineLimit(1...5)
                    .foregroundStyle(ConvokeStyle.text)
                    .tint(yellow)
                    .focused(focused)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
                    .simultaneousGesture(TapGesture().onEnded {
                        if canEdit && !session.busy && !focused.wrappedValue { focused.wrappedValue = true }
                    })
                    .disabled(!canEdit)
                    .accessibilityIdentifier("chat-composer")
                    .padding(.leading, isExpanded || !canAttach ? 10 : 48)
                    .padding(.trailing, isExpanded ? 10 : showsPrimaryAction ? 92 : 46)
                    .zIndex(1)
                    .privacySensitive()
                toolbar
            }
            .animation(reduceMotion ? nil : .snappy(duration: 0.2), value: isExpanded)
            if draft.wrappedValue.utf16.count > 20_000 {
                Label("Message too long. Shorten it to send.", systemImage: "exclamationmark.circle")
                    .font(.footnote)
                    .foregroundStyle(ConvokeStyle.attention)
                    .padding(.horizontal, 10)
            }
        }
        .padding(5)
        .background(.regularMaterial, in: shape)
        .overlay {
            shape
                .strokeBorder(ConvokeStyle.line.opacity(0.7))
                .allowsHitTesting(false)
        }
        .disabled(session.busy)
        .onDisappear { dictation.leaveComposer() }
        .onChange(of: chatCovered) { _, covered in
            if covered { dictation.leaveComposer() }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { dictation.cancel() }
        }
        .onChange(of: question) { _, _ in dictation.cancel() }
        .onChange(of: canEdit) { _, editable in
            if !editable { dictation.cancel() }
        }
        .onChange(of: session.busy) { _, busy in
            if busy { dictation.cancel() }
        }
        .onReceive(ComposerDictation.interruptions) { _ in dictation.cancel() }
        .modifier(ComposerDictationAlert(dictation: dictation))
    }

    private var toolbar: some View {
        HStack(spacing: 2) {
            if canAttach {
                SendFileButton(attachmentSources: $attachmentSources, onImportingChange: { importing = $0 }) { attachment in
                    session.setAttachment(attachment, in: chatID)
                }
                .disabled(!dictation.isIdle)
            }
            ComposerModelControls(session: session, current: current, chatID: chatID, request: $requestedSettings)
                .disabled(!dictation.isIdle)
                .frame(width: isExpanded ? nil : 0)
                .clipped()
                .opacity(isExpanded ? 1 : 0)
                .allowsHitTesting(isExpanded)
                .accessibilityHidden(!isExpanded)
            Spacer(minLength: 0)
            microphone
            if canSubmit {
                primaryButton(send, icon: "arrow.up", label: sendLabel)
            } else if hasContent && session.hasPending(in: chatID) {
                primaryButton(send, icon: "arrow.up", label: sendLabel, enabled: false)
            } else if let runID = current.stopRunID {
                primaryButton(.stop(runID), icon: "stop.fill", label: "Stop Run")
            } else if hasContent {
                primaryButton(send, icon: "arrow.up", label: sendLabel, enabled: false)
            }
        }
    }

    private func startDictation() {
        dictation.start { phrase in
            let existing = draft.wrappedValue
            let separator = existing.isEmpty || existing.last?.isWhitespace == true ? "" : " "
            draft.wrappedValue = existing + separator + phrase
        }
    }

    private var microphone: some View {
        Button {
            if dictation.isListening {
                dictation.stop()
            } else {
                startDictation()
            }
        } label: {
            Image(systemName: dictation.isListening ? "stop.circle.fill" : "mic")
                .font(.system(size: 19, weight: .medium))
                .foregroundStyle(dictation.isListening ? yellow : ConvokeStyle.text)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(dictation.isListening ? "Finish dictation" : "Dictate message")
        .disabled(!canEdit || (!dictation.isIdle && !dictation.isListening))
    }

    private func primaryButton(_ action: ChatSession.Action, icon: String, label: LocalizedStringKey,
                               enabled: Bool = true) -> some View {
        Button(role: action.role) { review(action) } label: {
            Image(systemName: icon)
                .font(.system(size: 15, weight: .bold))
                .foregroundStyle(enabled ? Color.black : ConvokeStyle.muted)
                .frame(width: 34, height: 34)
                .background(enabled ? yellow : ConvokeStyle.raised, in: Circle())
                .frame(width: 44, height: 44)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .disabled(!enabled)
    }

}

extension ChatSession.Action {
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
