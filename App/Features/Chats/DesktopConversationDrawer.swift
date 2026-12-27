import ConvokeDomain
import Foundation
import SwiftUI

struct DesktopConversationDrawer: View {
    let session: ChatSession
    let selectedChatID: String?
    let pinScope: String
    let isOpen: Bool
    let onSelect: (ChatSummary) -> Void
    let onNewChat: () -> Void
    let onSettings: () -> Void
    let onClose: (() -> Void)?

    @AppStorage private var storedPins: Data
    @State private var projectExpansion: [String: Bool] = [:]
    @State private var searching = false
    @State private var query = ""
    @FocusState private var searchFocused: Bool
    @AccessibilityFocusState(for: .voiceOver) private var headingFocused: Bool

    init(session: ChatSession, selectedChatID: String?, pinScope: String, isOpen: Bool,
         onSelect: @escaping (ChatSummary) -> Void, onNewChat: @escaping () -> Void,
         onSettings: @escaping () -> Void, onClose: (() -> Void)? = nil) {
        self.session = session
        self.selectedChatID = selectedChatID
        self.pinScope = pinScope
        self.isOpen = isOpen
        self.onSelect = onSelect
        self.onNewChat = onNewChat
        self.onSettings = onSettings
        self.onClose = onClose
        _storedPins = AppStorage(wrappedValue: Data(), DrawerPins.key(for: pinScope))
    }

    var body: some View {
        VStack(spacing: 0) {
            if searching {
                searchField
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
            } else {
                drawerHeading
            }

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 20) {
                    if session.directoryFailed, session.sections != nil {
                        directoryNotice
                    }
                    if let sections = session.sections, !sections.isEmpty {
                        conversations(sections)
                    } else {
                        directoryState
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
            }
            .scrollDismissesKeyboard(.interactively)
            .refreshable { await session.refreshDirectory() }

            actions
        }
        .onChange(of: isOpen) { _, open in
            if !open { endSearch() }
        }
        .task(id: isOpen) {
            if isOpen {
                await Task.yield()
                if !Task.isCancelled { headingFocused = true }
            } else {
                headingFocused = false
            }
        }
    }

    private var drawerHeading: some View {
        HStack(spacing: 10) {
            Text("Conversations")
                .font(.title2.weight(.semibold))
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityAddTraits(.isHeader)
                .accessibilityFocused($headingFocused)

            if let onClose {
                Button(action: onClose) {
                    Image(systemName: "xmark")
                        .font(.subheadline.weight(.semibold))
                        .frame(width: 44, height: 44)
                        .background(ConvokeStyle.raised, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close conversations")
            }
        }
        .foregroundStyle(ConvokeStyle.text)
        .padding(.horizontal, 24)
        .padding(.vertical, 8)
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            HStack(spacing: 9) {
                Image(systemName: "magnifyingglass")
                    .foregroundStyle(ConvokeStyle.muted)
                    .accessibilityHidden(true)
                TextField("Search chats", text: $query)
                    .focused($searchFocused)
                    .textFieldStyle(.plain)
                    .foregroundStyle(ConvokeStyle.text)
                    .privacySensitive()
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                    .onSubmit { searchFocused = false }
                if !query.isEmpty {
                    Button {
                        query = ""
                        searchFocused = true
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(ConvokeStyle.muted)
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("Clear search")
                }
            }
            .padding(.leading, 12)
            .padding(.trailing, query.isEmpty ? 12 : 0)
            .frame(minHeight: 44)
            .background(ConvokeStyle.raised, in: Capsule())
            .onAppear { searchFocused = true }

            Button("Cancel", action: endSearch)
                .foregroundStyle(ConvokeStyle.text)
                .frame(minWidth: 44, minHeight: 44)
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder private func conversations(_ sections: [ChatSection]) -> some View {
        let filter = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let pins = DrawerPins(data: storedPins)
        let projects = sections.filter { $0.project != nil }
        let ungrouped = sections.first { $0.project == nil }?.chats ?? []

        if filter.isEmpty {
            let pinnedProjects = projects.filter { pins.projects.contains($0.id ?? "") }
            let pinnedChats = sections.flatMap(\.chats).filter { pins.chats.contains($0.id) }
            let otherProjects = projects.filter { !pins.projects.contains($0.id ?? "") }

            if !pinnedProjects.isEmpty || !pinnedChats.isEmpty {
                conversationSection("Pinned") {
                    projectRows(pinnedProjects, pins: pins)
                    ForEach(pinnedChats) { chat in
                        chatRow(chat, symbol: "pin")
                    }
                }
            }
            if !otherProjects.isEmpty {
                conversationSection("Projects") {
                    projectRows(otherProjects, pins: pins)
                }
            }
            if !ungrouped.isEmpty {
                conversationSection("Chats") {
                    ForEach(ungrouped) { chat in chatRow(chat) }
                }
            }
        } else {
            let terms = filter.split(whereSeparator: \.isWhitespace).map(String.init)
            let results = sections.flatMap { section in
                section.chats.filter { chat in
                    terms.allSatisfy { term in
                        chat.title.localizedStandardContains(term)
                            || section.project?.name.localizedStandardContains(term) == true
                    }
                }
            }

            if results.isEmpty {
                ChatEmptyState(symbol: "magnifyingglass", title: "No matching chats",
                               message: "Try a different chat or project name.")
                    .padding(.vertical, 30)
            } else {
                conversationSection("Search results") {
                    ForEach(results) { chat in
                        chatRow(chat, showsProject: true)
                    }
                }
            }
        }
    }

    private var directoryNotice: some View {
        Button {
            Task { await session.refreshDirectory() }
        } label: {
            HStack(spacing: 8) {
                Text("Couldn’t refresh chats")
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text("Retry")
                    .fontWeight(.semibold)
            }
            .font(.subheadline)
            .foregroundStyle(ConvokeStyle.text)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(minHeight: 44)
            .background(ConvokeStyle.raised, in: RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Couldn’t refresh chats. Retry")
    }

    @ViewBuilder private var directoryState: some View {
        if session.directoryFailed && session.sections == nil {
            VStack(spacing: 8) {
                ChatEmptyState(symbol: "wifi.exclamationmark", title: "Couldn’t load chats",
                               message: "Check your connection to the paired computer.")
                Button("Try Again") { Task { await session.refreshDirectory() } }
                    .buttonStyle(.bordered)
                    .tint(ConvokeStyle.accent)
                    .frame(minHeight: 44)
            }
            .padding(.vertical, 30)
        } else if session.sections != nil {
            ChatEmptyState(symbol: "bubble.left.and.bubble.right", title: "No shared chats",
                           message: "Chats shared from your desktop will appear here.")
                .padding(.vertical, 30)
        } else {
            ProgressView("Loading chats…")
                .tint(ConvokeStyle.accent)
                .foregroundStyle(ConvokeStyle.muted)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 30)
        }
    }

    private func conversationSection<Content: View>(_ title: LocalizedStringKey,
                                                    @ViewBuilder content: () -> Content) -> some View {
        LazyVStack(alignment: .leading, spacing: 3) {
            Text(title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(ConvokeStyle.muted)
                .padding(.horizontal, 10)
                .padding(.bottom, 5)
                .accessibilityAddTraits(.isHeader)
            content()
        }
    }

    @ViewBuilder private func projectRows(_ sections: [ChatSection], pins: DrawerPins) -> some View {
        ForEach(sections) { section in
            if let project = section.project {
                let containsSelection = section.chats.contains { $0.id == selectedChatID }
                let expanded = projectExpansion[project.id] ?? containsSelection
                let pinned = pins.projects.contains(project.id)
                Button {
                    projectExpansion[project.id] = !expanded
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "folder")
                            .foregroundStyle(ConvokeStyle.muted)
                            .accessibilityHidden(true)
                        Text(verbatim: project.name)
                            .lineLimit(2)
                            .privacySensitive()
                        Spacer(minLength: 6)
                        Image(systemName: expanded ? "chevron.down" : "chevron.forward")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(ConvokeStyle.muted)
                            .accessibilityHidden(true)
                    }
                    .font(.body.weight(.medium))
                    .foregroundStyle(ConvokeStyle.text)
                    .padding(.horizontal, 10)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityValue(expanded ? "Expanded" : "Collapsed")
                .contextMenu {
                    Button {
                        var updated = DrawerPins(data: storedPins)
                        DrawerPins.toggle(project.id, in: &updated.projects)
                        storedPins = updated.data
                    } label: {
                        Label(pinned ? "Unpin project" : "Pin project",
                              systemImage: pinned ? "pin.slash" : "pin")
                    }
                }

                if expanded {
                    ForEach(section.chats) { chat in chatRow(chat) }
                        .padding(.leading, 20)
                }
            }
        }
    }

    private func chatRow(_ chat: ChatSummary, symbol: String? = nil,
                         showsProject: Bool = false) -> some View {
        let selected = chat.id == selectedChatID
        let unconfirmed = session.uncertain[chat.id] != nil
        let displayStatus = chat.sidebarStatus ?? chat.status
        let running = displayStatus == "running"
        let needsInput = displayStatus == "waiting_for_input"
        let failed = displayStatus == "failed" || displayStatus == "error"

        return Button {
            endSearch()
            onSelect(chat)
        } label: {
            HStack(spacing: 9) {
                if let symbol {
                    Image(systemName: symbol)
                        .foregroundStyle(ConvokeStyle.muted)
                        .accessibilityHidden(true)
                }
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: chat.title)
                        .font(.body.weight(selected ? .semibold : .regular))
                        .lineLimit(2)
                        .privacySensitive()
                    if showsProject, let project = chat.project {
                        Text(verbatim: project.name)
                            .font(.caption)
                            .foregroundStyle(ConvokeStyle.muted)
                            .lineLimit(1)
                            .privacySensitive()
                    }
                }
                Spacer(minLength: 0)
                if unconfirmed || running || needsInput || failed {
                    let activity = ChatActivity(displayStatus)
                    Image(systemName: unconfirmed ? "exclamationmark.circle" : activity.symbol)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(unconfirmed ? ConvokeStyle.attention : activity.color)
                        .accessibilityLabel(Text(unconfirmed ? "Check message delivery" : activity.title))
                }
            }
            .foregroundStyle(ConvokeStyle.text)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .frame(minHeight: 44)
            .background(selected ? ConvokeStyle.raised : Color.clear, in: RoundedRectangle(cornerRadius: 12))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .contextMenu {
            DesktopChatPinButton(pinScope: pinScope, chatID: chat.id)
        }
    }

    private var actions: some View {
        HStack(spacing: 8) {
            if session.canCreateChat {
                Button {
                    endSearch()
                    onNewChat()
                } label: {
                    Label("New", systemImage: "square.and.pencil")
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                        .padding(.horizontal, 15)
                        .frame(minHeight: 48)
                        .foregroundStyle(Color.black)
                        .background(Color(red: 1, green: 0.8, blue: 0.12), in: Capsule())
                }
                .accessibilityLabel("New chat")
            }

            Spacer(minLength: 0)

            HStack(spacing: 0) {
                Button {
                    if searching { searchFocused = true }
                    else { searching = true }
                } label: {
                    Image(systemName: "magnifyingglass")
                        .frame(width: 46, height: 48)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("Search chats")

                Button {
                    endSearch()
                    onSettings()
                } label: {
                    Image(systemName: "gearshape")
                        .frame(width: 46, height: 48)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("Settings")
            }
            .font(.system(size: 19, weight: .medium))
            .foregroundStyle(ConvokeStyle.text)
            .background(ConvokeStyle.raised, in: Capsule())
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 18)
        .padding(.vertical, 8)
        .background(ConvokeStyle.panel)
    }

    private func endSearch() {
        searchFocused = false
        searching = false
        query = ""
    }
}

struct DesktopChatPinButton: View {
    let chatID: String
    @AppStorage private var storedPins: Data

    init(pinScope: String, chatID: String) {
        self.chatID = chatID
        _storedPins = AppStorage(wrappedValue: Data(), DrawerPins.key(for: pinScope))
    }

    var body: some View {
        let pinned = DrawerPins(data: storedPins).chats.contains(chatID)
        Button {
            var pins = DrawerPins(data: storedPins)
            DrawerPins.toggle(chatID, in: &pins.chats)
            storedPins = pins.data
        } label: {
            Label(pinned ? "Unpin chat" : "Pin chat", systemImage: pinned ? "pin.slash" : "pin")
        }
    }
}

private struct DrawerPins: Codable {
    var projects: Set<String> = []
    var chats: Set<String> = []

    init(data: Data) {
        if let decoded = try? JSONDecoder().decode(Self.self, from: data) { self = decoded }
    }

    var data: Data { (try? JSONEncoder().encode(self)) ?? Data() }

    static func key(for pinScope: String) -> String { "desktop.conversationPins.\(pinScope)" }

    static func toggle(_ id: String, in ids: inout Set<String>) {
        if !ids.insert(id).inserted { ids.remove(id) }
    }
}
