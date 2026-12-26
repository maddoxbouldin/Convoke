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
            if !message.blocks.isEmpty {
                ReplyTimeline(blocks: message.blocks).equatable()
                    .contextMenu { messageActions }
            } else if !message.text.isEmpty {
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
            ForEach(Array(ReplyMarkdown.parse(source).enumerated()), id: \.offset) { _, block in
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
                case .table(let rows):
                    ReplyTable(rows: rows)
                case .rule:
                    Divider().padding(.vertical, 3)
                case .quote(let quote):
                    Text(inlineMarkdown(quote))
                        .foregroundStyle(ConvokeStyle.muted)
                        .lineSpacing(3)
                        .textSelection(.enabled)
                        .padding(.leading, 12)
                        .overlay(alignment: .leading) { Rectangle().fill(ConvokeStyle.line).frame(width: 3) }
                case .list(let items, let start):
                    VStack(alignment: .leading, spacing: 5) {
                        ForEach(Array(items.enumerated()), id: \.offset) { index, item in
                            HStack(alignment: .firstTextBaseline, spacing: 8) {
                                Text(verbatim: start.map { "\($0 + index)." } ?? "•")
                                Text(inlineMarkdown(item)).textSelection(.enabled).lineSpacing(3)
                            }
                            .accessibilityElement(children: .combine)
                        }
                    }
                    .padding(.leading, 6)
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
                        .modifier(TranscriptHorizontalScroll())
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

}

private func inlineMarkdown(_ text: String) -> AttributedString {
    let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
    return (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
}

private struct ReplyTable: View {
    let rows: [[String]]
    @ScaledMetric(relativeTo: .subheadline) private var unit: CGFloat = 8

    var body: some View {
        let widths = (rows.first ?? []).indices.map { column in
            let longest = rows.map { $0[column].prefix(28).count }.max() ?? 0
            return CGFloat(min(27, max(10, longest + 2))) * unit
        }
        return ScrollView(.horizontal) {
            Grid(alignment: .topLeading, horizontalSpacing: 1, verticalSpacing: 1) {
                ForEach(Array(rows.enumerated()), id: \.offset) { row, values in
                    GridRow {
                        ForEach(values.indices, id: \.self) { column in
                            Text(inlineMarkdown(values[column]))
                                .font(row == 0 ? .subheadline.weight(.semibold) : .subheadline)
                                .lineSpacing(2)
                                .textSelection(.enabled)
                                .padding(9)
                                .frame(width: widths[column], alignment: .leading)
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxHeight: .infinity, alignment: .topLeading)
                                .background(row == 0 ? ConvokeStyle.raised : ConvokeStyle.panel)
                                .accessibilityLabel(Text(verbatim: row == 0 ? values[column] : "\(rows[0][column]), \(values[column])"))
                                .accessibilityAddTraits(row == 0 ? .isHeader : [])
                        }
                    }
                }
            }
            .background(ConvokeStyle.line)
            .clipShape(RoundedRectangle(cornerRadius: 10))
            .overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(ConvokeStyle.line).allowsHitTesting(false) }
        }
        .modifier(TranscriptHorizontalScroll())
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
