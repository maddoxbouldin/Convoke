import ConvokeDomain
import SwiftUI

struct InboxRow: View {
    let item: InboxItem
    let deadline: Date?
    let now: Date
    @Environment(\.dynamicTypeSize) private var typeSize

    private var color: Color {
        if deadline != nil { return ConvokeStyle.muted }
        switch item.status.section {
        case .attention: return ConvokeStyle.attention
        case .working: return ConvokeStyle.online
        case .unsent: return ConvokeStyle.accent
        default: return item.status == .unread ? ConvokeStyle.accent : ConvokeStyle.muted
        }
    }

    private var symbol: String {
        if deadline != nil { return "clock" }
        switch item.status {
        case .approval: return "hand.raised"
        case .input: return "questionmark.bubble"
        case .uncertain: return "envelope.badge"
        case .failed: return "exclamationmark.circle"
        case .running: return "waveform"
        case .draft: return "square.and.pencil"
        case .unread: return "circle.fill"
        case .completed: return "checkmark.circle"
        case .cancelled: return "stop.circle"
        case .idle, .unknown: return "bubble.left"
        }
    }

    private var title: String {
        item.chat.title.isEmpty ? "Conversation" : item.chat.title
    }

    private var location: String {
        [item.chat.project?.name, item.deviceName].compactMap { $0 }.joined(separator: " · ")
    }

    private var detail: String {
        var parts = [item.status.rawValue]
        if item.uncertain && item.status != .uncertain { parts.append("Check delivery") }
        if item.unsent && !item.uncertain && item.status != .draft { parts.append("Draft") }
        if let provider = item.provider, !provider.isEmpty { parts.append(provider) }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: symbol)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(color)
                .frame(minWidth: 19)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                let layout = typeSize.isAccessibilitySize
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                    : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
                layout {
                    Text(verbatim: title)
                        .font(.body.weight(.medium))
                        .foregroundStyle(ConvokeStyle.text)
                        .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if let date = item.updatedAt {
                        Text(timestamp(date))
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(ConvokeStyle.muted)
                            .fixedSize()
                            .accessibilityLabel(Text("Updated \(date, style: .relative) ago"))
                    }
                }
                Text(verbatim: location)
                    .font(.subheadline)
                    .foregroundStyle(ConvokeStyle.muted)
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                    .truncationMode(.middle)
                Text(verbatim: detail)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(color)
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                if let deadline {
                    Text("Snoozed until \(deadline.formatted(date: .abbreviated, time: .shortened))")
                        .font(.caption)
                        .foregroundStyle(ConvokeStyle.muted)
                }
            }
        }
        .padding(.vertical, 5)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
        .privacySensitive()
        .accessibilityElement(children: .combine)
        .accessibilityHint("Opens this conversation")
    }

    private func timestamp(_ date: Date) -> String {
        let elapsed = now.timeIntervalSince(date)
        switch elapsed {
        case ..<60: return "Now"
        case ..<3600: return "\(Int(elapsed / 60))m"
        case ..<86400: return "\(Int(elapsed / 3600))h"
        case ..<604800: return "\(Int(elapsed / 86400))d"
        default:
            if Calendar.current.isDate(date, equalTo: now, toGranularity: .year) {
                return date.formatted(.dateTime.month(.abbreviated).day())
            }
            return date.formatted(date: .numeric, time: .omitted)
        }
    }
}
