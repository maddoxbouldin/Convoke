import SwiftUI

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
    @Environment(\.scenePhase) private var phase

    func body(content: Content) -> some View {
        content
            .task(id: phase == .background) {
                guard !Task.isCancelled else { return }
                if phase == .background { session.pause(screen) }
                else { session.open(screen) }
            }
            .onDisappear { session.pause(screen) }
    }
}
