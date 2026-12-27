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
    @State private var showingDrafts = false
    @State private var jump: MessageJump?
    private enum ReadingTarget: Hashable { case menu, title }
    @AccessibilityFocusState private var readingTarget: ReadingTarget?
    @State private var openedFromDrawer = false
    @State private var drawerOpen: Bool
    @State private var showingSettings = false
    @State private var showingReview = false
    @State private var showingCommands = false
    @State private var showingOutbox = false
    @State private var developerTool: DeveloperTool?
    @State private var cannotStart = false
    @AppStorage("convoke.liveActivity") private var liveActivity = true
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

    private enum DeveloperTool: String, Identifiable {
        case terminal, git, setup
        var id: Self { self }
    }

    init(desktop: ActiveDesktop, hub: DeviceHub) {
        self.desktop = desktop
        self.hub = hub
        let directory = desktop.bridge.initialWorkspace
        _session = State(initialValue: ChatSession(client: desktop.bridge, directory: directory,
            outboxDevice: desktop.controls ? desktop.savedID : nil, allowOffline: desktop.controls) {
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
                            .environment(\.chatCovered, drawerOpen || showingSettings || panel != nil || renaming || showingReview || showingCommands || showingOutbox || developerTool != nil)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                        tabs
                    }
                } drawer: {
                    DesktopConversationDrawer(session: session, selectedChatID: chat?.id,
                        pinScope: pinScope, isOpen: drawerOpen, onSelect: select,
                        onNewChat: newThread, onSettings: settings, onClose: { drawerOpen = false })
                }
            case .inbox:
                NavigationStack {
                    InboxBrowser(hub: hub, session: session, hasNewDraft: newDraft.hasDrafts,
                                 select: select)
                        .toolbar {
                            if newDraft.hasDrafts && session.canCreateChat {
                                ToolbarItem(placement: .topBarLeading) {
                                    Button { openDrafts() } label: {
                                        Label("\(newDraft.draftCount) drafts", systemImage: "square.and.pencil")
                                    }
                                    .accessibilityLabel("Open drafts, \(newDraft.draftCount) saved")
                                    .disabled(hub.isBusy)
                                }
                            }
                        }
                        .safeAreaInset(edge: .bottom, spacing: 0) { tabs }
                }
            case .workspace:
                NavigationStack {
                    WorkspaceView(client: desktop.bridge, onExpired: session.onExpired,
                                  openChat: select, startChat: { project in
                        guard newDraft.start(projectID: project?.id) else { cannotStart = true; return }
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
                    DesktopSettings(hub: hub, hasDrafts: session.hasUnsent || newDraft.hasDrafts)
                        .safeAreaInset(edge: .bottom, spacing: 0) { tabs }
                }
            }
        }
        .background(ConvokeStyle.canvas.ignoresSafeArea())
        .modifier(OutboxMonitor(session: session, newDraft: newDraft, desktop: desktop, hub: hub))
        .onOpenURL { url in
            guard url.absoluteString == "convoke-status://inbox",
                  hub.session?.id == desktop.id, !hub.isBusy, !session.busy, !opening,
                  panel == nil, !showingDrafts, !showingSettings, !showingCommands, !showingReview,
                  !showingOutbox, developerTool == nil else { return }
            if case .sending = newDraft.delivery { return }
            focused = false
            drawerOpen = false
            hub.tab = .inbox
        }
        .task(id: "\(phase == .active)-\(liveActivity)-\(hub.networkRevision)") {
            guard phase == .active else { return }
            await observeStatus()
        }
        .task(id: "\(phase == .active)-\(hub.tab)-\(chat == nil)-\(hub.networkRevision)-\(liveActivity)") {
            guard phase == .active, hub.tab != .inbox, hub.tab != .devices else { return }
            while !Task.isCancelled {
                let idleScreen = hub.tab == .screens || (hub.tab == .chats && chat == nil)
                if !hub.isBusy, hub.devices.contains(where: {
                    ($0.id == desktop.savedID && idleScreen) ||
                    ($0.id != desktop.savedID && !hub.hiddenFromInbox.contains($0.id))
                }) {
                    await hub.refresh(otherComputers: !idleScreen)
                }
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
            }
        }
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
        .sheet(isPresented: $showingOutbox) { OutboxView(session: session) }
        .sheet(item: $developerTool) { selected in
            NavigationStack {
                if let chat {
                    switch selected {
                    case .terminal:
                        PhoneTerminalView(bridge: desktop.bridge, chatID: chat.id)
                    case .git:
                        PhoneGitView(bridge: desktop.bridge, chatID: chat.id)
                            .toolbar {
                                ToolbarItem(placement: .confirmationAction) {
                                    Button("Done") { developerTool = nil }
                                }
                            }
                    case .setup:
                        List {
                            Section("On your computer") {
                                Text("In Settings → Remote Control, turn off phone access. Choose Tailscale or Internet and enable Use desktop permissions and Terminal and Git on iPhone. Start phone access with a new link.")
                                Text("Use Full access for this chat. Anyone with the link can run commands as you. Keep it private.")
                            }
                            Section("On iPhone") {
                                Text("Pair using the new workspace link and allow remote controls. Open this menu again for Terminal and Git.")
                            }
                        }
                        .navigationTitle("Developer tools")
                        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { developerTool = nil } } }
                    }
                }
            }
        }
        .sheet(isPresented: $showingReview) {
            if let chat { ChatReviewView(session: session, chatID: chat.id) }
        }
        .sheet(isPresented: $showingCommands) {
            if let chat { ChatCommandsView(session: session, chatID: chat.id) }
        }
        .sheet(isPresented: $showingSettings) {
            ChatPreferences(device: deviceName, supportsLiveUpdates: desktop.bridge.allowsLiveUpdates) {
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
        .alert("Couldn’t start another draft", isPresented: $cannotStart) {
            Button("Open drafts") { openDrafts() }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Check your current draft or free up a saved slot before starting another.")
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
                .chatShortcuts(commands: { focused = false; showingCommands = true },
                               files: { focused = false; showingReview = true },
                               find: { show(.find) }, agents: { show(.agents) }, manage: { show(.management) })
                .id(chat.id)
        } else if session.canCreateChat {
            NativeNewChat(client: desktop.bridge, focused: $focused,
                          onExpired: session.onExpired, onCreated: select, draftState: newDraft,
                          showingDrafts: $showingDrafts)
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
                            Button("Command activity", systemImage: "terminal") {
                                focused = false
                                showingCommands = true
                            }
                            Button("Files & changes", systemImage: "doc.on.doc") {
                                focused = false
                                showingReview = true
                            }
                            if desktop.bridge.allowsWorkbench {
                                Button("Terminal", systemImage: "terminal.fill") { focused = false; developerTool = .terminal }
                                Button("Git", systemImage: "arrow.triangle.branch") { focused = false; developerTool = .git }
                            } else {
                                Button("Set up developer tools", systemImage: "wrench.and.screwdriver") {
                                    focused = false
                                    developerTool = .setup
                                }
                            }
                            Button("Subagents", systemImage: "person.2") { show(.agents) }
                            Button("Chat details and queue", systemImage: "list.bullet") { show(.management) }
                        }
                        .disabled(current == nil)
                    }
                    if desktop.controls {
                        Button("Outbox (\(session.outboxCount))", systemImage: "tray.and.arrow.up") {
                            focused = false
                            showingOutbox = true
                        }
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
            HStack(spacing: 2) {
                tab(.chats, label: "Chats", icon: "bubble.left.and.bubble.right")
                tab(.inbox, label: "Inbox", icon: "tray")
                tab(.workspace, label: "Workspace", icon: "folder")
                tab(.screens, label: "Screens", icon: "display")
                tab(.devices, label: "Devices", icon: "laptopcomputer.and.iphone")
            }
            .padding(.horizontal, 8)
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
            VStack(spacing: 3) {
                Image(systemName: icon)
                    .symbolVariant(selected ? .fill : .none)
                    .font(.system(size: 18, weight: .medium))
                    .frame(height: 22)
                Text(label).font(.caption2.weight(selected ? .semibold : .medium))
                    .lineLimit(1).minimumScaleFactor(0.8)
            }
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            .foregroundStyle(selected ? ConvokeStyle.text : ConvokeStyle.muted)
            .frame(maxWidth: .infinity, minHeight: 46)
            .background(selected ? ConvokeStyle.panel : Color.clear, in: Capsule())
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(opening || session.busy || hub.isBusy)
        .accessibilityLabel(Text(label))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .modifier(InboxBadge(hub: hub, session: session, enabled: value == .inbox))
    }

    // Reuse the data gathered by each screen. No competing HTTP requests or
    // repeated comparisons of the entire transcript as the composer changes.
    private func observeStatus() async {
        var observed = Date.distantPast
        while !Task.isCancelled {
            if let snapshot = await desktop.bridge.recentDirectory,
               snapshot.date > observed, Date.now.timeIntervalSince(snapshot.date) < 15 {
                guard !Task.isCancelled, hub.session?.id == desktop.id else { return }
                observed = snapshot.date
                hub.received(snapshot.chats, from: desktop)
                let live = AgentLiveStatus.shared
                live.directory(snapshot.chats, session: desktop.id, at: snapshot.date)
                if hub.tab == .chats, !session.failed, let current, snapshot.chats.contains(current.detail.summary) {
                    live.chat(current.detail, needsApproval: !current.approvals.isEmpty, session: desktop.id)
                }
            }
            do { try await Task.sleep(for: .seconds(2)) } catch { return }
        }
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

    private func openDrafts() {
        newThread()
        focused = false
        showingDrafts = newDraft.delivery == .ready && newDraft.hasDrafts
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
