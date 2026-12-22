import ConvokeDomain
import Foundation
import SwiftUI
import UIKit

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
            .background(ConvokeStyle.raised, in: RoundedRectangle(cornerRadius: 21, style: .continuous))
            .accessibilityLabel(Text("You: \(message.text)"))
            .contextMenu { messageActions }
            artifacts()
        }
    }

    private var assistantMessage: some View {
        VStack(alignment: .leading, spacing: 10) {
            if !message.text.isEmpty {
                ChatResponseText(source: message.text)
                    .equatable()
                    .contextMenu { messageActions }
            }
            fileNames
            artifacts()
            if !message.text.isEmpty {
                HStack(spacing: 0) {
                    TranscriptCopyButton(text: message.text, title: "Copy reply", compact: true)
                    ShareLink(item: message.text) {
                        Image(systemName: "square.and.arrow.up").frame(width: 44, height: 44)
                    }
                    .accessibilityLabel("Share reply")
                }
                .font(.footnote)
                .buttonStyle(.plain)
                .foregroundStyle(ConvokeStyle.muted)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private var messageActions: some View {
        if !message.text.isEmpty {
            Button("Copy message", systemImage: "doc.on.doc") {
                UIPasteboard.general.string = message.text
                AccessibilityNotification.Announcement("Message copied").post()
            }
            ShareLink(item: message.text) { Label("Share message", systemImage: "square.and.arrow.up") }
        }
    }

    @ViewBuilder private var fileNames: some View {
        if !message.fileNames.isEmpty {
            Label(message.fileNames.joined(separator: ", "), systemImage: "paperclip")
                .font(.subheadline)
                .foregroundStyle(ConvokeStyle.muted)
        }
    }
}

struct ChatResponseText: View, Equatable {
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
                case .heading(let level, let title):
                    Text(inlineMarkdown(title))
                        .font(level == 1 ? .title2.bold() : level == 2 ? .title3.bold() : .headline)
                        .accessibilityAddTraits(.isHeader)
                        .textSelection(.enabled)
                case .code(let language, let text):
                    VStack(alignment: .leading, spacing: 0) {
                        HStack {
                            Text(verbatim: language.isEmpty ? "Code" : language)
                                .lineLimit(1)
                            Spacer()
                            TranscriptCopyButton(text: text, title: "Copy code", compact: false)
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(ConvokeStyle.muted)
                        .padding(.horizontal, 12)
                        Divider()
                        ScrollView(.horizontal) {
                            Text(verbatim: text)
                                .font(.system(.footnote, design: .monospaced))
                                .lineSpacing(3)
                                .textSelection(.enabled)
                                .padding(12)
                        }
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
        case heading(Int, String)
        case code(String, String)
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
        var language = ""
        func flushProse() {
            let text = part.joined(separator: "\n").trimmingCharacters(in: .newlines)
            if !text.isEmpty { output.append(.prose(text)) }
            part.removeAll(keepingCapacity: true)
        }
        for line in lines {
            let marker = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if let open = fence {
                if marker.count >= open.count && marker.allSatisfy({ $0 == open.first }) {
                    output.append(.code(language, part.joined(separator: "\n")))
                    part.removeAll(keepingCapacity: true)
                    fence = nil
                } else {
                    part.append(line)
                }
            } else if let character = marker.first, character == "`" || character == "~",
                      marker.prefix(while: { $0 == character }).count >= 3 {
                flushProse()
                fence = String(marker.prefix(while: { $0 == character }))
                let info = marker.drop(while: { $0 == character }).split(whereSeparator: { $0.isWhitespace }).first
                language = info.map { String($0.prefix(40)) } ?? ""
            } else {
                let hashes = line.prefix(while: { $0 == "#" }).count
                if (1...6).contains(hashes), line.dropFirst(hashes).first?.isWhitespace == true {
                    flushProse()
                    let title = line.dropFirst(hashes).trimmingCharacters(in: .whitespaces)
                    output.append(.heading(hashes, title))
                } else if line.hasPrefix("- ") || line.hasPrefix("* ") {
                    part.append("• " + line.dropFirst(2))
                } else {
                    part.append(line)
                }
            }
        }
        if fence != nil {
            output.append(.code(language, part.joined(separator: "\n")))
        } else {
            flushProse()
        }
        return output
    }
}

private struct TranscriptCopyButton: View {
    let text: String
    let title: LocalizedStringKey
    let compact: Bool
    @State private var copied = false

    var body: some View {
        Button {
            UIPasteboard.general.string = text
            copied = true
            AccessibilityNotification.Announcement("Copied").post()
        } label: {
            HStack(spacing: 5) {
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                if !compact { Text(copied ? "Copied" : title) }
            }
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(text.isEmpty)
        .accessibilityLabel(copied ? "Copied" : title)
        .task(id: copied) {
            guard copied else { return }
            do { try await Task.sleep(for: .seconds(1.5)) } catch { return }
            copied = false
        }
    }
}
