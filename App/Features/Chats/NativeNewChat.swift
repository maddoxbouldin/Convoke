import ConvokeDomain
import SwiftUI

struct NativeNewChat: View {
    private struct FirstMessage: Equatable {
        let text: String
        let projectID: String?
        let model: ModelSelection?
        let attachment: ChatSession.Attachment?
    }

    let client: any DesktopManagement
    let focused: FocusState<Bool>.Binding
    let onExpired: @MainActor () -> Void
    let onCreated: @MainActor (ChatSummary) -> Void

    @Environment(\.scenePhase) private var scenePhase
    @State private var draft = ""
    @State private var projectID: String?
    @State private var selection: ModelSelection?
    @State private var selectedLabel: String?
    @State private var attachment: ChatSession.Attachment?
    @State private var importingAttachment = false
    @State private var reviewing = false
    @State private var reviewedMessage: FirstMessage?
    @State private var showingModel = false
    @Environment(\.chatCovered) private var chatCovered
    @State private var dictation = ComposerDictation()

    private let yellow = Color(red: 1, green: 0.79, blue: 0.08)
    private var firstMessage: FirstMessage {
        FirstMessage(text: draft, projectID: projectID, model: selection, attachment: attachment)
    }

    private var greeting: LocalizedStringKey {
        switch Calendar.current.component(.hour, from: Date()) {
        case 5..<12: "Good morning"
        case 12..<18: "Good afternoon"
        default: "Good evening"
        }
    }

    var body: some View {
        ManagementForm(client: client, poll: false, onExpired: onExpired,
                       load: { try await client.workspace() }) { state, monitor in
            if state.canCreateChat {
                VStack(spacing: 0) {
                    Spacer(minLength: 0)
                    ViewThatFits(in: .vertical) {
                        VStack(spacing: 6) {
                            Text(greeting).foregroundStyle(ConvokeStyle.text)
                            Text("What are we working on?").foregroundStyle(ConvokeStyle.muted)
                        }
                        .font(.title3.weight(.semibold))
                        .multilineTextAlignment(.center)
                        .accessibilityElement(children: .combine)
                        .accessibilityAddTraits(.isHeader)
                        .padding(.vertical, 16)
                        Color.clear.frame(height: 0).accessibilityHidden(true)
                    }
                    Spacer(minLength: 0)
                    composer(state, monitor: monitor)
                }
                .frame(maxWidth: 680)
                .padding(.horizontal, 14)
                .padding(.bottom, 8)
            } else if !state.isWorkspace, let only = state.chats.first, state.chats.count == 1 {
                ProgressView("Opening chat…").task { onCreated(only) }
            } else {
                ContentUnavailableView("Chat creation unavailable", systemImage: "lock",
                                       description: Text("Check workspace sharing and desktop controls."))
            }
        }
        .sheet(isPresented: $showingModel) {
            NavigationStack {
                ModelEditor(client: client, chatID: nil, draft: $selection, onExpired: onExpired,
                            onDraftLabel: { selectedLabel = $0 })
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Cancel") { showingModel = false }
                        }
                        if selection != nil {
                            ToolbarItem(placement: .topBarTrailing) {
                                Button("Use Desktop Default") {
                                    selection = nil
                                    selectedLabel = nil
                                    showingModel = false
                                }
                            }
                        }
                    }
            }
            .presentationDragIndicator(.visible)
            .presentationDetents([.fraction(0.65), .large])
        }
        .onDisappear { dictation.cancel() }
        .onChange(of: chatCovered) { _, covered in
            if covered { dictation.cancel() }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { dictation.cancel() }
        }
        .onReceive(ComposerDictation.interruptions) { _ in dictation.cancel() }
        .alert("Dictation unavailable", isPresented: Binding(
            get: { dictation.problem != nil },
            set: { if !$0 { dictation.problem = nil } }
        )) {
            Button("OK") {}
        } message: {
            Text(dictation.problem ?? "")
        }
    }

    private func composer(_ state: WorkspaceState, monitor: ManagementMonitor<WorkspaceState>) -> some View {
        let shape = RoundedRectangle(cornerRadius: 24)
        let canSend = canCreate(in: state, monitor: monitor)

        return VStack(alignment: .leading, spacing: 6) {
            VStack(alignment: .leading, spacing: 2) {
                if let attachment {
                    attachmentChip(attachment)
                }
                TextField(dictation.isListening ? "Listening…" : "Ask anything", text: $draft, axis: .vertical)
                    .font(.body)
                    .textFieldStyle(.plain)
                    .lineLimit(1...5)
                    .tint(yellow)
                    .focused(focused)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .padding(.horizontal, 10)
                    .privacySensitive()
                    .accessibilityLabel("First message")
                HStack(spacing: 2) {
                    if client is any NewChatAttachmentService && attachment == nil {
                        SendFileButton(onImportingChange: { importingAttachment = $0 }) { attachment in
                            self.attachment = attachment
                        }
                        .disabled(!dictation.isIdle)
                    }
                    projectPicker(state).disabled(!dictation.isIdle)
                    modelButton
                    Spacer(minLength: 0)
                    microphone
                    if !draft.isEmpty || attachment != nil {
                        Button {
                            focused.wrappedValue = false
                            reviewedMessage = firstMessage
                            reviewing = true
                        } label: {
                            Image(systemName: "arrow.up")
                                .font(.system(size: 15, weight: .bold))
                                .foregroundStyle(canSend ? Color.black : ConvokeStyle.muted)
                                .frame(width: 34, height: 34)
                                .background(canSend ? yellow : ConvokeStyle.raised, in: Circle())
                                .frame(width: 44, height: 44)
                                .contentShape(Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Create chat and send")
                        .disabled(!canSend)
                    }
                }
            }
            .padding(5)
            .background(.regularMaterial, in: shape)
            .overlay {
                shape.strokeBorder(ConvokeStyle.line.opacity(0.7)).allowsHitTesting(false)
            }
            if draft.utf16.count > 20_000 {
                Text("Shorten the message to 20,000 characters.")
                    .font(.footnote)
                    .foregroundStyle(ConvokeStyle.attention)
            }
            if !state.hasProject(projectID) {
                Text("This project is no longer available. Choose another project.")
                    .font(.footnote)
                    .foregroundStyle(ConvokeStyle.attention)
            }
        }
        .onDisappear { dictation.cancel() }
        .confirmationDialog("Create chat and send?", isPresented: $reviewing,
                            titleVisibility: .visible, presenting: reviewedMessage) { message in
            Button("Create Chat and Send") {
                guard message == firstMessage, canCreate(in: state, monitor: monitor) else { return }
                create(message, monitor: monitor)
            }
            Button("Cancel", role: .cancel) {}
        } message: { message in
            if let attachment = message.attachment {
                Text("Your desktop may share “\(attachment.name)” with the model provider. Sending opens the chat on your computer and may use paid credits.")
            } else {
                Text("Sending opens this chat on your computer and may use paid credits.")
            }
        }
        .onChange(of: reviewing) { _, isReviewing in
            if !isReviewing { reviewedMessage = nil }
        }
    }

    private func canCreate(in state: WorkspaceState, monitor: ManagementMonitor<WorkspaceState>) -> Bool {
        guard monitor.ready, monitor.notice == nil, state.canCreateChat, state.hasProject(projectID),
              draft.utf16.count <= 20_000, dictation.isIdle, !importingAttachment else { return false }
        guard let attachment else { return ManagementInput.validMessage(draft) }
        return client is any NewChatAttachmentService && (1...AttachmentLimits.maxBytes).contains(attachment.data.count)
    }

    private func attachmentChip(_ attachment: ChatSession.Attachment) -> some View {
        HStack(spacing: 8) {
            Label(attachment.name, systemImage: "doc")
                .font(.subheadline.weight(.medium))
                .lineLimit(1)
                .padding(.leading, 11)
                .privacySensitive()
            Button {
                self.attachment = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(ConvokeStyle.muted)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Remove attachment")
        }
        .background(ConvokeStyle.raised, in: RoundedRectangle(cornerRadius: 11))
        .padding(.horizontal, 4)
    }

    private func projectPicker(_ state: WorkspaceState) -> some View {
        let projectName = state.projects.first { $0.id == projectID }?.name
        let projectLabel = projectName.map { Text(verbatim: $0) }
            ?? (projectID == nil ? Text("No project") : Text("Unavailable"))

        return Menu {
            Picker("Project", selection: $projectID) {
                Text("No project").tag(nil as String?)
                ForEach(state.projects) { project in
                    Text(verbatim: project.name).tag(Optional(project.id))
                }
                if let projectID, !state.hasProject(projectID) {
                    Text("Unavailable").tag(Optional(projectID))
                }
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: projectID == nil ? "folder" : "folder.fill")
                    .font(.system(size: 17, weight: .medium))
                if projectID != nil {
                    projectLabel
                        .font(.subheadline.weight(.medium))
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
            }
            .foregroundStyle(ConvokeStyle.text)
            .padding(.horizontal, 7)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Project")
        .accessibilityValue(projectLabel)
    }

    private var modelButton: some View {
        let title = selectedLabel.map { Text(verbatim: $0) } ?? Text("Desktop default")
        return Button {
            dictation.cancel()
            focused.wrappedValue = false
            showingModel = true
        } label: {
            ViewThatFits(in: .horizontal) {
                title
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                Image(systemName: "cpu")
                    .font(.system(size: 17, weight: .medium))
            }
            .foregroundStyle(ConvokeStyle.text)
            .padding(.horizontal, 6)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Model")
        .accessibilityValue(title)
    }

    private var microphone: some View {
        Button {
            if dictation.isListening {
                dictation.stop()
            } else {
                dictation.start { phrase in
                    if let last = draft.last, !last.isWhitespace { draft += " " }
                    draft += phrase
                }
            }
        } label: {
            Image(systemName: dictation.isListening ? "stop.circle.fill" : "mic")
                .font(.system(size: 19, weight: .medium))
                .foregroundStyle(dictation.isListening ? yellow : ConvokeStyle.text)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(dictation.isListening ? "Finish dictation" : "Dictate first message")
        .disabled(!dictation.isIdle && !dictation.isListening)
    }

    private func create(_ message: FirstMessage, monitor: ManagementMonitor<WorkspaceState>) {
        monitor.submit {
            let operationID = UUID()
            let created: ChatSummary
            if let file = message.attachment {
                guard let uploads = client as? any NewChatAttachmentService else { throw DesktopActionError.rejected }
                created = try await uploads.createWithAttachment(
                    message.text, name: file.name, data: file.data, projectID: message.projectID,
                    selection: message.model, operationID: operationID
                )
            } else {
                created = try await client.create(message.text, projectID: message.projectID, selection: message.model,
                                                  operationID: operationID)
            }
            try Task.checkCancellation()
            draft = ""
            attachment = nil
            onCreated(created)
            return "Chat created."
        }
    }
}
