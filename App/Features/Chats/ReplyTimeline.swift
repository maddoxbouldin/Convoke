import ConvokeDomain
import SwiftUI

struct ReplyTimeline: View, Equatable {
    let blocks: [ReplyBlock]

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                switch block {
                case .text(let source):
                    ChatResponseText(source: source).equatable()
                case .activity(let actions):
                    ActivityGroup(actions: actions)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .foregroundStyle(ConvokeStyle.text)
        .privacySensitive()
    }
}

private struct ActivityGroup: View {
    let actions: [ReplyBlock.Action]

    private var summary: String {
        if actions.count == 1, let first = actions.first { return first.title }
        if let active = actions.last(where: { $0.running }) {
            return "\(active.title) · \(actions.count) actions"
        }
        let failures = actions.filter(\.failed).count
        if failures > 0 { return "\(actions.count) actions · \(failures) failed" }
        if actions.allSatisfy({ $0.symbol == "terminal" && $0.title == "Ran command" }) {
            return "Ran \(actions.count) commands"
        }
        return "\(actions.count) actions"
    }

    private var label: some View {
        HStack(spacing: 9) {
            if actions.contains(where: \.running) {
                ProgressView().controlSize(.small)
            } else {
                Image(systemName: actions.first?.symbol ?? "list.bullet")
            }
            Text(verbatim: summary).multilineTextAlignment(.leading)
        }
        .font(.subheadline.weight(.medium))
        .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
        .contentShape(Rectangle())
    }

    var body: some View {
        Group {
            if actions.count == 1 && actions.first?.details.isEmpty == true {
                label
            } else {
                DisclosureGroup {
                    VStack(alignment: .leading, spacing: 12) {
                        ForEach(Array(actions.enumerated()), id: \.offset) { _, action in
                            VStack(alignment: .leading, spacing: 5) {
                                if actions.count > 1 {
                                    Label(action.title, systemImage: action.symbol)
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(action.failed ? ConvokeStyle.attention : ConvokeStyle.text)
                                }
                                ForEach(Array(action.details.enumerated()), id: \.offset) { _, detail in
                                    Text(verbatim: detail)
                                        .font(.footnote)
                                        .textSelection(.enabled)
                                }
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.leading, 14)
                    .padding(.vertical, 6)
                    .overlay(alignment: .leading) { Rectangle().fill(ConvokeStyle.line).frame(width: 2) }
                } label: { label }
                .tint(ConvokeStyle.muted)
            }
        }
        .foregroundStyle(actions.contains(where: \.failed) ? ConvokeStyle.attention : ConvokeStyle.muted)
    }
}
