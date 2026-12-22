import ConvokeDomain
import Foundation
import SwiftUI

struct TranscriptMessage<Artifacts: View>: View {
    let message: ChatMessage
    @ViewBuilder let artifacts: () -> Artifacts

    var body: some View {
        Group {
            if message.role == .user {
                HStack(alignment: .top, spacing: 0) {
                    Spacer(minLength: 34)
                    userMessage
                }
            } else {
                assistantMessage
            }
        }
        .foregroundStyle(ConvokeStyle.text)
        .privacySensitive()
    }

    private var userMessage: some View {
        VStack(alignment: .trailing, spacing: 7) {
            Text("You")
                .font(.caption.weight(.medium))
                .foregroundStyle(ConvokeStyle.muted)
                .padding(.trailing, 3)
            VStack(alignment: .leading, spacing: 8) {
                if !message.text.isEmpty {
                    Text(verbatim: message.text)
                        .font(.body)
                        .lineSpacing(3)
                        .textSelection(.enabled)
                }
                fileNames
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .background(ConvokeStyle.raised, in: UnevenRoundedRectangle(
                topLeadingRadius: 18, bottomLeadingRadius: 18, bottomTrailingRadius: 6, topTrailingRadius: 18
            ))
            artifacts()
        }
    }

    private var assistantMessage: some View {
        VStack(alignment: .leading, spacing: 10) {
            ChatAssistantHeading()
            if !message.text.isEmpty {
                ChatResponseText(source: message.text)
            }
            fileNames
            artifacts()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private var fileNames: some View {
        if !message.fileNames.isEmpty {
            Label(message.fileNames.joined(separator: ", "), systemImage: "paperclip")
                .font(.subheadline)
                .foregroundStyle(ConvokeStyle.muted)
        }
    }
}

struct ChatAssistantHeading: View {
    var inProgress = false

    var body: some View {
        HStack(spacing: 7) {
            ConvokeMark(size: 22)
                .accessibilityHidden(true)
            Text("Convoke")
                .font(.subheadline.weight(.semibold))
            if inProgress {
                Text("In progress")
                    .font(.caption)
                    .foregroundStyle(ConvokeStyle.muted)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

private struct ChatResponseText: View {
    let source: String

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                switch block {
                case .prose(let text):
                    Text(inlineMarkdown(text))
                        .font(.body)
                        .lineSpacing(3)
                        .textSelection(.enabled)
                case .code(let text):
                    ScrollView(.horizontal) {
                        Text(verbatim: text)
                            .font(.system(.footnote, design: .monospaced))
                            .lineSpacing(3)
                            .textSelection(.enabled)
                            .padding(12)
                    }
                    .background(ConvokeStyle.panel, in: RoundedRectangle(cornerRadius: 12))
                    .overlay {
                        RoundedRectangle(cornerRadius: 12).strokeBorder(ConvokeStyle.line)
                            .allowsHitTesting(false)
                    }
                }
            }
        }
        .tint(ConvokeStyle.accent)
        .environment(\.openURL, OpenURLAction { url in
            guard ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
                  url.host?.isEmpty == false, url.user == nil, url.password == nil else { return .discarded }
            return .systemAction
        })
    }

    private enum Block {
        case prose(String)
        case code(String)
    }

    private func inlineMarkdown(_ text: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        return (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
    }

    private var blocks: [Block] {
        let lines = source.components(separatedBy: "\n")
        var output: [Block] = []
        var part: [String] = []
        var fence: String?
        for line in lines {
            let marker = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if let open = fence {
                if marker.count >= open.count && marker.allSatisfy({ $0 == open.first }) {
                    output.append(.code(part.joined(separator: "\n")))
                    part.removeAll(keepingCapacity: true)
                    fence = nil
                } else {
                    part.append(line)
                }
            } else if let character = marker.first, character == "`" || character == "~",
                      marker.prefix(while: { $0 == character }).count >= 3 {
                if !part.isEmpty { output.append(.prose(part.joined(separator: "\n"))) }
                part.removeAll(keepingCapacity: true)
                fence = String(marker.prefix(while: { $0 == character }))
            } else {
                part.append(line)
            }
        }
        if !part.isEmpty {
            let remainder = part.joined(separator: "\n")
            output.append(fence == nil ? .prose(remainder) : .code(remainder))
        }
        return output
    }
}
