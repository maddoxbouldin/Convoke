import ConvokeDomain
import Foundation
import SwiftUI

struct DesktopChats: View {
    private struct SearchResult: Identifiable {
        let section: ChatSection
        let chats: [ChatSummary]
        var id: String? { section.id }
    }

    @State private var session: ChatSession
    @State private var query = ""

    init(client: any ConvokeClient & ApprovalService, onExpired: @escaping @MainActor () -> Void) {
        _session = State(initialValue: ChatSession(client: client, onExpired: onExpired))
    }

    var body: some View {
        GeometryReader { geometry in
            ScrollView {
                VStack(spacing: 20) {
                    if let sections = session.sections, !sections.isEmpty {
                        searchField
                        chatGroups(sections)
                    } else {
                        listState
                            .frame(minHeight: max(0, geometry.size.height - 48))
                    }
                }
                .frame(maxWidth: 700)
                .padding(.horizontal, 20)
                .padding(.vertical, 16)
                .frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .background(ConvokeStyle.canvas.ignoresSafeArea())
        .navigationTitle("Chats")
        .navigationBarTitleDisplayMode(.large)
        .toolbarBackground(ConvokeStyle.canvas, for: .navigationBar)
        .modifier(ChatPolling(session: session, screen: .list))
    }

    private var searchField: some View {
        HStack(spacing: 10) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(ConvokeStyle.muted)
                .accessibilityHidden(true)
            TextField("Search chats", text: $query)
                .textFieldStyle(.plain)
                .foregroundStyle(ConvokeStyle.text)
                .privacySensitive()
                .autocorrectionDisabled()
                .submitLabel(.search)
            if !query.isEmpty {
                Button {
                    query = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(ConvokeStyle.muted)
                        .frame(width: 44, height: 44)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear search")
            }
        }
        .frame(minHeight: 48)
        .padding(.leading, 14)
        .padding(.trailing, 4)
        .background(ConvokeStyle.panel, in: RoundedRectangle(cornerRadius: 15))
        .overlay {
            RoundedRectangle(cornerRadius: 15).strokeBorder(ConvokeStyle.line)
                .allowsHitTesting(false)
        }
    }

    @ViewBuilder private func chatGroups(_ sections: [ChatSection]) -> some View {
        let search = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let results = sections.compactMap { section -> SearchResult? in
            let matches = section.chats.filter {
                search.isEmpty || $0.title.localizedStandardContains(search)
                    || section.project?.name.localizedStandardContains(search) == true
            }
            return matches.isEmpty ? nil : SearchResult(section: section, chats: matches)
        }

        if results.isEmpty {
            ChatEmptyState(symbol: "magnifyingglass", title: "No matching chats",
                           message: "Try a different chat or project name.")
                .padding(.vertical, 36)
        } else {
            LazyVStack(alignment: .leading, spacing: 22) {
                ForEach(results) { result in
                    let section = result.section
                    let chats = result.chats
                    VStack(alignment: .leading, spacing: 9) {
                        Label {
                            Text(section.project?.name ?? "Shared chats")
                                .privacySensitive(section.project != nil)
                        } icon: {
                            Image(systemName: section.project == nil ? "tray" : "folder")
                        }
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(ConvokeStyle.muted)
                        .accessibilityAddTraits(.isHeader)
                        .padding(.leading, 4)

                        VStack(spacing: 0) {
                            ForEach(chats) { chat in
                                if chat.id != chats.first?.id {
                                    Rectangle()
                                        .fill(ConvokeStyle.line)
                                        .frame(height: 1 / 3)
                                        .padding(.leading, 62)
                                        .accessibilityHidden(true)
                                }
                                NavigationLink {
                                    DesktopTranscript(session: session, chat: chat)
                                        .id(chat.id)
                                } label: {
                                    ChatListRow(chat: chat, unconfirmed: session.uncertain[chat.id] != nil && !session.busy)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .background(ConvokeStyle.panel, in: RoundedRectangle(cornerRadius: 17))
                        .clipShape(RoundedRectangle(cornerRadius: 17))
                        .overlay {
                            RoundedRectangle(cornerRadius: 17).strokeBorder(ConvokeStyle.line)
                                .allowsHitTesting(false)
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder private var listState: some View {
        if session.failed {
            VStack(spacing: 14) {
                ChatEmptyState(symbol: "wifi.exclamationmark", title: "Couldn’t load chats",
                               message: "Convoke is reconnecting to your desktop.")
                Button("Try Again") { session.open(.list) }
                    .buttonStyle(.bordered)
                    .tint(ConvokeStyle.accent)
                    .frame(minHeight: 44)
            }
        } else if session.sections != nil {
            ChatEmptyState(symbol: "bubble.left.and.bubble.right", title: "No shared chats",
                           message: "Chats shared from your desktop will appear here.")
        } else {
            ProgressView("Loading chats…")
                .tint(ConvokeStyle.accent)
                .foregroundStyle(ConvokeStyle.muted)
        }
    }
}

private struct ChatListRow: View {
    let chat: ChatSummary
    let unconfirmed: Bool

    var body: some View {
        let status = ChatActivity(chat.status)
        HStack(spacing: 12) {
            Image(systemName: status.symbol)
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(status.color)
                .frame(width: 36, height: 36)
                .background(status.color.opacity(0.11), in: RoundedRectangle(cornerRadius: 10))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: chat.title)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(ConvokeStyle.text)
                    .privacySensitive()
                if unconfirmed {
                    Label("Check message delivery", systemImage: "exclamationmark.circle")
                        .font(.caption)
                        .foregroundStyle(ConvokeStyle.attention)
                } else {
                    HStack(spacing: 6) {
                        Text(verbatim: status.title)
                            .foregroundStyle(status.color)
                        if let updated = chatUpdateDate {
                            Circle()
                                .fill(ConvokeStyle.muted)
                                .frame(width: 2, height: 2)
                                .accessibilityHidden(true)
                            Text(updated, format: .relative(presentation: .named))
                                .foregroundStyle(ConvokeStyle.muted)
                        }
                    }
                    .font(.caption)
                }
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.forward")
                .font(.caption.weight(.semibold))
                .foregroundStyle(ConvokeStyle.muted)
                .accessibilityHidden(true)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(minHeight: 62)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private var chatUpdateDate: Date? {
        (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(chat.updatedAt))
            ?? (try? Date.ISO8601FormatStyle().parse(chat.updatedAt))
    }
}

struct ChatActivity {
    let title: String
    let symbol: String
    let color: Color

    init(_ status: String) {
        switch status {
        case "running":
            title = "Running"
            symbol = "waveform"
            color = ConvokeStyle.online
        case "waiting_for_input":
            title = "Needs input"
            symbol = "questionmark.bubble"
            color = ConvokeStyle.attention
        case "failed", "error":
            title = "Failed"
            symbol = "exclamationmark.circle"
            color = ConvokeStyle.attention
        case "completed":
            title = "Completed"
            symbol = "checkmark.bubble"
            color = ConvokeStyle.accent
        case "idle", "":
            title = "Idle"
            symbol = "bubble.left"
            color = ConvokeStyle.muted
        default:
            title = status.replacingOccurrences(of: "_", with: " ").capitalized
            symbol = "bubble.left"
            color = ConvokeStyle.muted
        }
    }
}

struct ChatEmptyState: View {
    let symbol: String
    let title: LocalizedStringKey
    let message: LocalizedStringKey

    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: symbol)
                .font(.system(size: 24, weight: .medium))
                .foregroundStyle(ConvokeStyle.accent)
                .frame(width: 58, height: 58)
                .background(ConvokeStyle.panel, in: RoundedRectangle(cornerRadius: 18))
                .accessibilityHidden(true)
            Text(title)
                .font(.title3.weight(.semibold))
                .foregroundStyle(ConvokeStyle.text)
                .accessibilityAddTraits(.isHeader)
            Text(message)
                .font(.subheadline)
                .foregroundStyle(ConvokeStyle.muted)
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: 310)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 16)
    }
}

struct ChatPolling: ViewModifier {
    let session: ChatSession
    let screen: ChatSession.Screen
    @State private var started = false
    @Environment(\.scenePhase) private var phase

    func body(content: Content) -> some View {
        content
            .task(id: phase) {
                guard !Task.isCancelled else { return }
                if phase == .active && !started { started = true; session.open(screen) }
                if phase == .background { started = false; session.pause(screen) }
            }
            .onDisappear { started = false; session.pause(screen) }
    }
}
