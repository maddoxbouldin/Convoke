import ConvokeDomain
import ConvokeRemote
import SwiftUI

private struct ChatCoveredKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    var chatCovered: Bool {
        get { self[ChatCoveredKey.self] }
        set { self[ChatCoveredKey.self] = newValue }
    }
}

struct NativeChatShell: View {
    let desktop: ActiveDesktop
    let hub: DeviceHub
    @State private var session: ChatSession
    @State private var chat: ChatSummary?
    @State private var newDraft = NewChatDraft()
    @State private var jump: MessageJump?
    private enum ReadingTarget: Hashable { case menu, title }
    @AccessibilityFocusState private var readingTarget: ReadingTarget?
    @State private var openedFromDrawer = false
    @State private var drawerOpen: Bool
    @State private var showingSettings = false
    @State private var panel: Panel?
    @State private var panelChat: String?
    @State private var renaming = false
    @State private var proposedTitle = ""
    @State private var renameFailed = false
    @State private var opening = false
    @FocusState private var focused: Bool
    @Environment(\.scenePhase) private var phase

    private enum Panel: String, Identifiable {
        case management, agents, find
        var id: Self { self }
    }

    init(desktop: ActiveDesktop, hub: DeviceHub) {
        self.desktop = desktop
        self.hub = hub
        let directory = desktop.bridge.initialWorkspace
        _session = State(initialValue: ChatSession(client: desktop.bridge, directory: directory) {
            hub.disconnect(desktop, expired: true)
        })
        let restored = LastConversation.restore(for: desktop.savedID, from: directory)
        _chat = State(initialValue: restored)
        _drawerOpen = State(initialValue: restored == nil && !directory.canCreateChat && !directory.chats.isEmpty)
        #if DEBUG && targetEnvironment(simulator)
        if let sample = ProcessInfo.processInfo.environment["CONVOKE_LAYOUT"] {
            _drawerOpen = State(initialValue: sample == "drawer")
            if ["chat", "compose", "drawer", "running", "image", "table"].contains(sample) {
                _chat = State(initialValue: ChatSummary(id: "chat0", title: "Map design", status: "idle", updatedAt: ""))
            }
        }
        #endif
    }

    private var pinScope: String { (desktop.savedID ?? desktop.id).uuidString }
    private var current: ChatSession.Transcript? {
        guard let chat, let state = session.transcript, state.detail.summary.id == chat.id else { return nil }
        return state
    }
    private var deviceName: String {
        hub.devices.first { $0.id == desktop.savedID }?.name ?? desktop.name
    }

    var body: some View {
        Group {
            switch hub.tab {
            case .chats:
                DesktopConversationDrawerContainer(isOpen: $drawerOpen) {
                    // Keep the composer and tab bar in separate layout regions.
                    // An inset outside NavigationStack can overlay an inner inset.
                    VStack(spacing: 0) {
                        header
                        thread
                            .environment(\.chatCovered, drawerOpen || showingSettings || panel != nil || renaming)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                        tabs
                    }
                } drawer: {
                    DesktopConversationDrawer(session: session, selectedChatID: chat?.id,
                        pinScope: pinScope, isOpen: drawerOpen, onSelect: select,
                        onNewChat: newThread, onSettings: settings, onClose: { drawerOpen = false })
                }
            case .workspace:
                NavigationStack {
                    WorkspaceView(client: desktop.bridge, onExpired: session.onExpired,
                                  openChat: select, startChat: { project in
                        if newDraft.delivery == .ready { newDraft.projectID = project?.id }
                        newThread()
                    })
                        .safeAreaInset(edge: .bottom, spacing: 0) { tabs }
                }
            case .screens:
                VStack(spacing: 0) {
                    DesktopScreens(bridge: desktop.bridge, networkRevision: hub.networkRevision,
                                   onExpired: session.onExpired)
                    tabs
                }
            case .devices:
                NavigationStack {
                    DesktopSettings(hub: hub)
                        .safeAreaInset(edge: .bottom, spacing: 0) { tabs }
                }
            }
        }
        .background(ConvokeStyle.canvas.ignoresSafeArea())
        #if DEBUG && targetEnvironment(simulator)
        .task {
            if ProcessInfo.processInfo.environment["CONVOKE_LAYOUT"] == "compose" {
                try? await Task.sleep(for: .seconds(1))
                focused = true
            }
        }
        #endif
        .onChange(of: drawerOpen) { _, open in
            if open {
                focused = false
                openedFromDrawer = false
            } else if !showingSettings {
                readingTarget = openedFromDrawer && chat != nil ? .title : .menu
                openedFromDrawer = false
            }
        }
        .task(id: phase == .active && drawerOpen && hub.tab == .chats && !session.busy) {
            guard phase == .active, drawerOpen, hub.tab == .chats, !session.busy else { return }
            while !Task.isCancelled {
                await session.refreshDirectory()
                do { try await Task.sleep(for: .seconds(8)) } catch { break }
            }
        }
        .sheet(isPresented: $showingSettings) {
            ChatPreferences(device: deviceName) {
                showingSettings = false
                hub.tab = .devices
            }
        }
        .sheet(item: $panel, onDismiss: finishPanel) { destination in
            if let id = panelChat {
                NavigationStack {
                    Group {
                        switch destination {
                        case .management:
                            ChatManagementView(client: desktop.bridge, chatID: id, onExpired: session.onExpired)
                        case .agents:
                            agentList(id: id)
                        case .find:
                            FindInChat(messages: current?.detail.messages ?? []) { messageID in
                                jump = MessageJump(id: messageID)
                                panel = nil
                            }
                        }
                    }
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Done") { panel = nil }
                        }
                    }
                }
                .presentationDragIndicator(.visible)
            }
        }
        .alert("Rename chat", isPresented: $renaming) {
            TextField("Title", text: $proposedTitle)
            Button("Cancel", role: .cancel) {}
            Button("Save", action: rename)
                .disabled(ManagementInput.title(proposedTitle) == nil)
        }
        .alert("Couldn’t confirm the new name", isPresented: $renameFailed) {
            Button("OK") {}
        } message: {
            Text("Check the latest chat title before trying again.")
        }
    }

    @ViewBuilder private var thread: some View {
        if let chat {
            DesktopTranscript(session: session, chat: chat, focused: $focused,
                              manage: { show(.management) }, agents: { show(.agents) }, jump: jump)
                .id(chat.id)
        } else if session.canCreateChat {
            NativeNewChat(client: desktop.bridge, focused: $focused,
                          onExpired: session.onExpired, onCreated: select, draftState: newDraft)
        } else {
            VStack(spacing: 20) {
                ChatEmptyState(symbol: "bubble.left.and.bubble.right", title: "Your conversations",
                               message: "Choose a shared chat from \(deviceName).")
                Button("Browse chats") { drawerOpen = true }
                    .buttonStyle(.bordered)
                Button("Manage connection") { hub.tab = .devices }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(ConvokeStyle.canvas)
        }
    }

    private var header: some View {
        HStack(spacing: 12) {
            Button {
                drawerOpen = true
            } label: {
                VStack(alignment: .leading, spacing: 5) {
                    Capsule().frame(width: 19, height: 2)
                    Capsule().frame(width: 12, height: 2)
                }
                .frame(width: 44, height: 44)
                .background(.regularMaterial, in: Circle())
                .overlay { Circle().strokeBorder(ConvokeStyle.line.opacity(0.7)) }
            }
            .accessibilityLabel("Show conversations")
            .accessibilityFocused($readingTarget, equals: .menu)
            if let chat {
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: current?.detail.summary.title ?? chat.title)
                        .font(.headline)
                    Text(verbatim: deviceName.uppercased())
                        .font(.caption.weight(.medium))
                        .foregroundStyle(ConvokeStyle.muted)
                }
                .lineLimit(1)
                .privacySensitive()
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isHeader)
                .accessibilityFocused($readingTarget, equals: .title)
            }
            Spacer(minLength: 0)
            HStack(spacing: 0) {
                if chat != nil && session.canCreateChat {
                    Button(action: newThread) {
                        Image(systemName: "square.and.pencil")
                            .frame(width: 44, height: 44)
                    }
                    .accessibilityLabel("New chat")
                }
                Menu {
                    if let chat {
                        Section {
                            DesktopChatPinButton(pinScope: pinScope, chatID: chat.id)
                            if current?.canWrite == true {
                                Button("Rename", systemImage: "pencil") {
                                    proposedTitle = current?.detail.summary.title ?? chat.title
                                    renaming = true
                                }
                            }
                            Button("Copy thread ID", systemImage: "doc.on.doc") {
                                UIPasteboard.general.string = chat.id
                            }
                        }
                        Section {
                            Button("Find in chat", systemImage: "magnifyingglass") { show(.find) }
                                .disabled(current?.detail.messages.isEmpty != false)
                            Button("Subagents", systemImage: "person.2") { show(.agents) }
                            Button("Chat details and queue", systemImage: "list.bullet") { show(.management) }
                        }
                        .disabled(current == nil)
                    }
                    Button("Settings", systemImage: "gearshape", action: settings)
                } label: {
                    Image(systemName: "ellipsis")
                        .frame(width: 46, height: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("More options")
            }
            .disabled(opening || session.busy)
            .padding(.horizontal, 3)
            .background(.regularMaterial, in: Capsule())
            .overlay { Capsule().strokeBorder(ConvokeStyle.line.opacity(0.7)) }
        }
        .buttonStyle(.plain)
        .font(.body.weight(.semibold))
        .foregroundStyle(ConvokeStyle.text)
        .tint(ConvokeStyle.text)
        .padding(.horizontal, 16)
        .padding(.vertical, 5)
        .background(ConvokeStyle.canvas)
    }

    @ViewBuilder private var tabs: some View {
        if !focused {
            HStack {
                tab(.chats, label: "Chats", icon: "house")
                tab(.workspace, label: "Workspace", icon: "folder")
                tab(.screens, label: "Screens", icon: "display")
                tab(.devices, label: "Devices", icon: "laptopcomputer.and.iphone")
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 5)
            .frame(maxWidth: 560)
            .frame(maxWidth: .infinity)
            .background(ConvokeStyle.canvas)
        }
    }

    private func tab(_ value: DeviceHub.Tab, label: LocalizedStringKey, icon: String) -> some View {
        let selected = hub.tab == value
        return Button {
            if selected && value == .chats { drawerOpen = true }
            else { hub.tab = value }
        } label: {
            Image(systemName: icon)
                .symbolVariant(selected ? .fill : .none)
                .font(.system(size: 19, weight: .medium))
                .foregroundStyle(selected ? ConvokeStyle.text : ConvokeStyle.muted)
                .frame(width: 66, height: 44)
                .background(selected ? ConvokeStyle.panel : Color.clear, in: Capsule())
                .frame(maxWidth: .infinity)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(opening || session.busy)
        .accessibilityLabel(Text(label))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func agentList(id: String) -> some View {
        ManagementForm(client: desktop.bridge, onExpired: session.onExpired, load: {
            try await desktop.bridge.desktopState(chatID: id, agentID: nil)
        }) { state, _ in
            List {
                ForEach(state.detail.agents) { agent in
                    NavigationLink {
                        WorkerView(client: desktop.bridge, chatID: id, agentID: agent.id,
                                   onExpired: session.onExpired)
                    } label: {
                        let status = ChatActivity(agent.state)
                        VStack(alignment: .leading, spacing: 5) {
                            Text(verbatim: agent.name).font(.headline)
                            Label(status.title, systemImage: status.symbol)
                                .foregroundStyle(status.color)
                                .font(.footnote)
                        }
                        .padding(.vertical, 4)
                    }
                }
            }
            .overlay {
                if state.detail.agents.isEmpty {
                    ContentUnavailableView("No side chats yet", systemImage: "person.2")
                }
            }
        }
        .navigationTitle("Subagents")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func show(_ destination: Panel) {
        guard let id = chat?.id, !opening else { return }
        focused = false
        opening = true
        Task {
            defer { opening = false }
            guard await session.beginComposerSettings(in: id) else { return }
            guard chat?.id == id && hub.tab == .chats else {
                session.endComposerSettings(in: id)
                return
            }
            panelChat = id
            panel = destination
        }
    }

    private func finishPanel() {
        if let id = panelChat { session.endComposerSettings(in: id) }
        panelChat = nil
    }

    private func rename() {
        guard let id = chat?.id, let name = ManagementInput.title(proposedTitle) else { return }
        opening = true
        Task {
            defer { opening = false }
            guard await session.beginComposerSettings(in: id) else { return }
            defer { session.endComposerSettings(in: id) }
            do {
                try await desktop.bridge.rename(chatID: id, title: name, operationID: UUID())
            } catch {
                renameFailed = true
            }
        }
    }

    private func select(_ selected: ChatSummary) {
        focused = false
        jump = nil
        openedFromDrawer = drawerOpen
        chat = selected
        LastConversation.save(selected.id, for: desktop.savedID)
        drawerOpen = false
        hub.tab = .chats
    }

    private func newThread() {
        drawerOpen = false
        guard session.canCreateChat else { return }
        let alreadyNew = chat == nil && hub.tab == .chats
        jump = nil
        chat = nil
        LastConversation.save(nil, for: desktop.savedID)
        hub.tab = .chats
        focused = alreadyNew
    }

    private func settings() {
        focused = false
        drawerOpen = false
        showingSettings = true
    }
}
