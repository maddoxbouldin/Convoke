import SwiftUI

struct ChatShortcuts: Sendable {
    typealias Action = @MainActor @Sendable () -> Void

    var commands: Action?
    var files: Action?
    var find: Action?
    var agents: Action?
    var manage: Action?
}

private enum ChatShortcutsKey: EnvironmentKey {
    static let defaultValue = ChatShortcuts()
}

extension EnvironmentValues {
    var chatShortcuts: ChatShortcuts {
        get { self[ChatShortcutsKey.self] }
        set { self[ChatShortcutsKey.self] = newValue }
    }
}

extension View {
    func chatShortcuts(commands: ChatShortcuts.Action? = nil, files: ChatShortcuts.Action? = nil,
                       find: ChatShortcuts.Action? = nil, agents: ChatShortcuts.Action? = nil,
                       manage: ChatShortcuts.Action? = nil) -> some View {
        environment(\.chatShortcuts, ChatShortcuts(commands: commands, files: files, find: find,
                                                  agents: agents, manage: manage))
    }
}

struct ComposerShortcut: Identifiable {
    let id: String
    let symbol: String
    let label: LocalizedStringKey
    let open: @MainActor () -> Void
}

struct ComposerShortcuts: View {
    let suggestions: [ComposerShortcut]
    let select: (ComposerShortcut) -> Void
    let dismiss: () -> Void

    var body: some View {
        HStack(spacing: 4) {
            ScrollView(.horizontal) {
                HStack(spacing: 6) {
                    ForEach(suggestions) { shortcut in
                        Button { select(shortcut) } label: {
                            HStack(spacing: 6) {
                                Image(systemName: shortcut.symbol)
                                    .foregroundStyle(ConvokeStyle.accent)
                                Text(verbatim: "/" + shortcut.id)
                                    .fontWeight(.medium)
                            }
                            .font(.subheadline)
                            .padding(.vertical, 7)
                            .padding(.horizontal, 12)
                            .background(ConvokeStyle.raised, in: Capsule())
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .accessibilityLabel(Text(shortcut.label))
                        .accessibilityIdentifier("chat-shortcut-" + shortcut.id)
                    }
                }
                .padding(.leading, 6)
            }
            .scrollIndicators(.hidden)
            .scrollDismissesKeyboard(.never)
            .fixedSize(horizontal: false, vertical: true)

            Button(action: dismiss) {
                Image(systemName: "xmark")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(ConvokeStyle.muted)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("Dismiss shortcuts")
            .accessibilityHint("Keeps your text in the message")
        }
        .buttonStyle(.plain)
        .foregroundStyle(ConvokeStyle.text)
    }
}
