import ConvokeDomain
import Observation
import SwiftUI

@MainActor @Observable
final class NewChatDraft {
    enum Delivery: Equatable { case ready, sending(UUID), uncertain(UUID) }
    var delivery = Delivery.ready
    var text = ""
    var projectID: String?
    var model: ModelSelection?
    var selectedLabel: String?
    var attachment: ChatSession.Attachment?

    func reset() {
        delivery = .ready
        text = ""
        projectID = nil
        model = nil
        selectedLabel = nil
        attachment = nil
    }
}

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
    @Bindable var draftState: NewChatDraft

    @Environment(\.scenePhase) private var scenePhase
    @State private var importingAttachment = false
    @State private var reviewing = false
    @State private var reviewedMessage: FirstMessage?
    @State private var showingModel = false
    @Environment(\.chatCovered) private var chatCovered
    @State private var dictation = ComposerDictation()

    private let yellow = Color(red: 1, green: 0.79, blue: 0.08)
    private var firstMessage: FirstMessage {
        FirstMessage(text: draftState.text, projectID: draftState.projectID, model: draftState.model,
                     attachment: draftState.attachment)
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
                    if case .uncertain = draftState.delivery {
                        deliveryWarning
                    } else if case .sending = draftState.delivery, !monitor.sending {
                        ProgressView("Creating chat…").padding(.vertical, 8)
                    }
                    composer(state, monitor: monitor)
                        .disabled(draftState.delivery != .ready)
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
                ModelEditor(client: client, chatID: nil, draft: $draftState.model, onExpired: onExpired,
                            draftLabel: $draftState.selectedLabel)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Cancel") { showingModel = false }
                        }
                        if draftState.model != nil {
                            ToolbarItem(placement: .topBarTrailing) {
                                Button("Use Desktop Default") {
                                    draftState.model = nil
                                    draftState.selectedLabel = nil
                                    showingModel = false
                                }
                            }
                        }
                    }
            }
            .presentationDragIndicator(.visible)
            .presentationDetents([.fraction(0.65), .large])
        }
        .onDisappear { dictation.leaveComposer() }
        .onChange(of: chatCovered) { _, covered in
            if covered { dictation.leaveComposer() }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { dictation.cancel() }
        }
        .onReceive(ComposerDictation.interruptions) { _ in dictation.cancel() }
        .modifier(ComposerDictationAlert(dictation: dictation))
    }

    private var deliveryWarning: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label("Check your chats before sending again", systemImage: "exclamationmark.circle")
                .font(.subheadline.weight(.semibold))
            Text("Your computer may have created this chat. Swipe right to check your conversations.")
                .font(.footnote)
                .foregroundStyle(ConvokeStyle.muted)
            HStack {
                Button("I checked, edit draft") { draftState.delivery = .ready }
                    .frame(minHeight: 44)
                Spacer()
                Button("Discard draft", role: .destructive) { draftState.reset() }
                    .frame(minHeight: 44)
            }
            .font(.subheadline.weight(.medium))
        }
        .padding(14)
        .background(ConvokeStyle.panel, in: RoundedRectangle(cornerRadius: 20))
        .padding(.bottom, 8)
    }

    private func composer(_ state: WorkspaceState, monitor: ManagementMonitor<WorkspaceState>) -> some View {
        let shape = RoundedRectangle(cornerRadius: 24)
        let canSend = canCreate(in: state, monitor: monitor)

        return VStack(alignment: .leading, spacing: 6) {
            VStack(alignment: .leading, spacing: 2) {
                if let attachment = draftState.attachment {
                    ComposerAttachmentPreview(attachment: attachment) { draftState.attachment = nil }
                }
                ComposerDictationStatus(dictation: dictation)
                ComposerEditor(text: $draftState.text, focused: focused, placeholder: "Ask anything",
                               acceptsImage: client is any NewChatAttachmentService && draftState.attachment == nil
                                   && !importingAttachment && dictation.isIdle) {
                    draftState.attachment = $0
                }
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .padding(.horizontal, 10)
                    .privacySensitive()
                    .accessibilityLabel("First message")
                HStack(spacing: 2) {
                    if client is any NewChatAttachmentService && draftState.attachment == nil {
                        SendFileButton(onImportingChange: { importingAttachment = $0 }) { attachment in
                            draftState.attachment = attachment
                            focused.wrappedValue = true
                        }
                        .disabled(!dictation.isIdle)
                    }
                    projectPicker(state).disabled(!dictation.isIdle)
                    modelButton.disabled(!dictation.isIdle)
                    Spacer(minLength: 0)
                    microphone
                    if !draftState.text.isEmpty || draftState.attachment != nil {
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
            if draftState.text.utf16.count > 20_000 {
                Text("Shorten the message to 20,000 characters.")
                    .font(.footnote)
                    .foregroundStyle(ConvokeStyle.attention)
            }
            if !state.hasProject(draftState.projectID) {
                Text("This project is no longer available. Choose another project.")
                    .font(.footnote)
                    .foregroundStyle(ConvokeStyle.attention)
            }
        }
        .onDisappear { dictation.leaveComposer() }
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
        guard draftState.delivery == .ready, monitor.ready, monitor.notice == nil, state.canCreateChat, state.hasProject(draftState.projectID),
              draftState.text.utf16.count <= 20_000, dictation.isIdle, !importingAttachment else { return false }
        guard let attachment = draftState.attachment else { return ManagementInput.validMessage(draftState.text) }
        return client is any NewChatAttachmentService && (1...AttachmentLimits.maxBytes).contains(attachment.data.count)
    }

    private func projectPicker(_ state: WorkspaceState) -> some View {
        let projectID = draftState.projectID
        let projectName = state.projects.first { $0.id == projectID }?.name
        let projectLabel = projectName.map { Text(verbatim: $0) }
            ?? (projectID == nil ? Text("No project") : Text("Unavailable"))

        return Menu {
            Picker("Project", selection: $draftState.projectID) {
                Text("No project").tag(nil as String?)
                ForEach(state.projects) { project in
                    Text(verbatim: project.name).tag(Optional(project.id))
                }
                if let projectID, !state.hasProject(projectID) {
                    Text("Unavailable").tag(Optional(projectID))
                }
            }
        } label: {
            Group {
                if projectID != nil {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 5) {
                            Image(systemName: "folder.fill")
                            projectLabel.font(.subheadline.weight(.medium)).lineLimit(1)
                        }
                        .fixedSize(horizontal: true, vertical: false)
                        Image(systemName: "folder.fill")
                            .font(.system(size: 17, weight: .medium))
                    }
                } else {
                    Image(systemName: "folder")
                        .font(.system(size: 17, weight: .medium))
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
        let title = draftState.selectedLabel.map { Text(verbatim: $0) } ?? Text("Desktop default")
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
                    if let last = draftState.text.last, !last.isWhitespace { draftState.text += " " }
                    draftState.text += phrase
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
            guard draftState.delivery == .ready else { throw DesktopActionError.rejected }
            let operationID = UUID()
            draftState.delivery = .sending(operationID)
            let created: ChatSummary
            do {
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
            } catch {
                // The monitor belongs to the screen. Keep a lost receipt with
                // the draft even when the screen disappears during the write.
                draftState.delivery = (error as? DesktopActionError) == .rejected ? .ready : .uncertain(operationID)
                throw error
            }
            draftState.reset()
            try Task.checkCancellation()
            onCreated(created)
            return "Chat created."
        }
    }
}
