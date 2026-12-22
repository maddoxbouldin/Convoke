import ConvokeDomain
import SwiftUI

struct NativeNewChat: View {
    let client: any DesktopManagement
    let focused: FocusState<Bool>.Binding
    let onExpired: @MainActor () -> Void
    let onCreated: @MainActor (ChatSummary) -> Void

    @Environment(\.scenePhase) private var scenePhase
    @State private var draft = ""
    @State private var projectID: String?
    @State private var selection: ModelSelection?
    @State private var showingModel = false
    @State private var dictation = ComposerDictation()

    private let yellow = Color(red: 1, green: 0.79, blue: 0.08)

    var body: some View {
        ManagementForm(client: client, onExpired: onExpired, load: { try await client.workspace() }) { state, monitor in
            if state.canCreateChat {
                VStack(spacing: 0) {
                    Spacer(minLength: 0)
                    ViewThatFits(in: .vertical) {
                        Text("What are we working on?")
                            .font(.title2.weight(.semibold))
                            .foregroundStyle(ConvokeStyle.text)
                            .multilineTextAlignment(.center)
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
            } else {
                ContentUnavailableView("Chat creation unavailable", systemImage: "lock",
                                       description: Text("Check workspace sharing and desktop controls."))
            }
        }
        .sheet(isPresented: $showingModel) {
            NavigationStack {
                ModelEditor(client: client, chatID: nil, draft: $selection, onExpired: onExpired)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Cancel") { showingModel = false }
                        }
                        if selection != nil {
                            ToolbarItem(placement: .topBarTrailing) {
                                Button("Use Desktop Default") {
                                    selection = nil
                                    showingModel = false
                                }
                            }
                        }
                    }
            }
        }
        .onDisappear { dictation.cancel() }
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
        let canSend = ManagementInput.validMessage(draft) && state.hasProject(projectID) && dictation.isIdle

        return VStack(alignment: .leading, spacing: 6) {
            VStack(alignment: .leading, spacing: 2) {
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
                    projectPicker(state)
                    modelButton
                    Spacer(minLength: 0)
                    microphone
                    if !draft.isEmpty {
                        Button {
                            create(monitor)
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
            if !draft.isEmpty {
                Text("Sending opens this chat on your computer and may use paid credits.")
                    .font(.caption)
                    .foregroundStyle(ConvokeStyle.muted)
            }
        }
        .onDisappear { dictation.cancel() }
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
        let title = selection.map { Text(verbatim: $0.model) } ?? Text("Desktop default")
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

    private func create(_ monitor: ManagementMonitor<WorkspaceState>) {
        let (text, project, model) = (draft, projectID, selection)
        focused.wrappedValue = false
        monitor.submit {
            let created = try await client.create(text, projectID: project, selection: model, operationID: UUID())
            try Task.checkCancellation()
            draft = ""
            onCreated(created)
            return "Chat created."
        }
    }
}
