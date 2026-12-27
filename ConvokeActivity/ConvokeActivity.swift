import ActivityKit
import SwiftUI
import WidgetKit

private typealias Snapshot = AgentActivityAttributes.ContentState

@main
struct ConvokeActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: AgentActivityAttributes.self) { context in
            VStack(alignment: .leading, spacing: 7) {
                HStack(spacing: 7) {
                    ActivityGlyph(snapshot: context.state, stale: context.isStale)
                    ActivityCount(snapshot: context.state, stale: context.isStale)
                    Spacer(minLength: 4)
                    AttentionCount(snapshot: context.state, stale: context.isStale)
                }
                ActivityRows(snapshot: context.state, stale: context.isStale)
            }
            .padding(.horizontal, 15)
            .padding(.vertical, 12)
            .activityBackgroundTint(Color(white: 0.075).opacity(0.96))
            .activitySystemActionForegroundColor(.white)
            .widgetURL(URL(string: "convoke-status://inbox"))
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    ActivityCount(snapshot: context.state, stale: context.isStale)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    AttentionCount(snapshot: context.state, stale: context.isStale)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    ActivityRows(snapshot: context.state, stale: context.isStale)
                        .padding(.horizontal, 4)
                }
            } compactLeading: {
                ActivityGlyph(snapshot: context.state, stale: context.isStale)
            } compactTrailing: {
                if context.isStale {
                    Text("–").accessibilityLabel("Refresh needed")
                } else {
                    Text("\(context.state.active)")
                        .font(.subheadline.bold().monospacedDigit())
                        .accessibilityLabel("\(context.state.active) active chats")
                }
            } minimal: {
                ActivityGlyph(snapshot: context.state, stale: context.isStale)
            }
            .keylineTint(.yellow)
            .widgetURL(URL(string: "convoke-status://inbox"))
        }
    }
}

private struct ActivityGlyph: View {
    let snapshot: Snapshot
    let stale: Bool

    var body: some View {
        let waiting = snapshot.attention > 0
        Image(systemName: stale ? "clock" : waiting ? "exclamationmark.bubble.fill" : "waveform")
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(stale ? Color.gray : Color.yellow)
            .accessibilityLabel(stale ? "Refresh needed" : waiting ? "Needs attention" : "Convoke")
    }
}

private struct ActivityCount: View {
    let snapshot: Snapshot
    let stale: Bool

    var body: some View {
        Group {
            if stale {
                Text("Convoke")
            } else if snapshot.active == 0 {
                Text("Work complete")
            } else {
                Text(snapshot.active == 1 ? "1 active chat" : "\(snapshot.active) active chats")
            }
        }
        .font(.system(size: 15, weight: .semibold))
        .foregroundStyle(.white)
        .lineLimit(1)
        .minimumScaleFactor(0.75)
    }
}

private struct AttentionCount: View {
    let snapshot: Snapshot
    let stale: Bool

    var body: some View {
        Group {
            if stale {
                Text("Out of date")
            } else if snapshot.attention > 0 {
                Text(snapshot.attention == 1 ? "1 needs attention" : "\(snapshot.attention) need attention")
            } else {
                Text("Convoke")
            }
        }
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(snapshot.attention > 0 && !stale ? Color.yellow : Color(white: 0.72))
        .lineLimit(1)
        .minimumScaleFactor(0.75)
    }
}

private struct ActivityRows: View {
    let snapshot: Snapshot
    let stale: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if stale {
                Text("Open Convoke to refresh agent status.")
                    .font(.footnote)
                    .foregroundStyle(Color(white: 0.78))
            } else {
                ForEach(snapshot.rows.indices, id: \.self) { index in
                    ActivityRow(row: snapshot.rows[index], number: index + 1)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct ActivityRow: View {
    let row: AgentActivityAttributes.Row
    let number: Int

    private var style: (symbol: String, label: String, tint: Color) {
        switch row.status {
        case .approval: ("shield.lefthalf.filled", "Approval", .orange)
        case .input: ("questionmark.bubble.fill", "Input", .yellow)
        case .working: ("waveform", "Working", .cyan)
        case .done: ("checkmark.circle.fill", "Done", .mint)
        }
    }

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: style.symbol)
                .font(.system(size: 13, weight: .medium))
                .frame(width: 16)
                .foregroundStyle(style.tint)
                .accessibilityHidden(true)
            Text(row.title ?? "Chat \(number)")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(.white)
                .privacySensitive(row.title != nil)
            if let project = row.project {
                Text(project)
                    .font(.system(size: 11))
                    .foregroundStyle(Color(white: 0.72))
                    .frame(maxWidth: 75, alignment: .leading)
                    .privacySensitive()
            }
            Spacer(minLength: 0)
            Text(style.label)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(style.tint)
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(style.tint.opacity(0.14), in: Capsule())
                .fixedSize()
        }
        .lineLimit(1)
        .accessibilityElement(children: .combine)
    }
}
