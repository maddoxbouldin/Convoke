import ConvokeDomain
import SwiftUI

struct InboxBadge: ViewModifier {
    let hub: DeviceHub
    let session: ChatSession
    let enabled: Bool
    @AppStorage(InboxSnoozes.key) private var snoozeData = Data()

    func body(content: Content) -> some View {
        if enabled {
            TimelineView(.everyMinute) { context in
                let count = attention(at: context.date)
                content
                    .overlay(alignment: .topTrailing) {
                        if count > 0 {
                            Text(count > 99 ? "99+" : "\(count)")
                                .font(.system(size: 11, weight: .bold).monospacedDigit())
                                .foregroundStyle(.white)
                                .padding(.horizontal, 4)
                                .frame(minWidth: 18, minHeight: 18)
                                .background(Color.red, in: Capsule())
                                .accessibilityHidden(true)
                                .allowsHitTesting(false)
                        }
                    }
                    .accessibilityValue(count == 0 ? "" : "\(count) need attention")
            }
        } else {
            content
        }
    }

    private func attention(at now: Date) -> Int {
        let snoozes = InboxSnoozes.decode(snoozeData)
        var count = 0
        for (id, rows) in hub.inboxRows {
            for chat in rows {
                let uncertain = id == hub.session?.inboxID && session.uncertain[chat.id] != nil
                guard uncertain || Self.signals.contains(chat.status) ||
                      Self.signals.contains(chat.sidebarStatus ?? "") else { continue }
                let item = InboxItem(deviceID: id, deviceName: "", chat: chat,
                                     uncertain: uncertain, sidebarStatus: chat.sidebarStatus)
                if item.status.section == .attention && snoozes.deadline(for: item.id, now: now) == nil {
                    count += 1
                }
            }
        }
        return count
    }

    private static let signals: Set<String> = ["failed", "error", "waiting_for_input"]
}
