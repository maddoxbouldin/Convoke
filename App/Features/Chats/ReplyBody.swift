import SwiftUI

/// Parse block boundaries once per message, leaving inline Markdown to Foundation.
private enum ReplyBlock {
    case paragraph(String), heading(Int, String), bullet(String, String)
    case table([[String]]), code(String), rule

    static func parse(_ source: String) -> [Self] {
        let lines = source.components(separatedBy: "\n").map { $0.trimmingCharacters(in: .newlines) }
        var i = 0
        var blocks: [Self] = []
        func cells(_ line: String) -> [String] {
            var text = line.trimmingCharacters(in: .whitespaces)
            if text.first == "|" { text.removeFirst() }
            if text.last == "|" { text.removeLast() }
            return text.components(separatedBy: "|").map { $0.trimmingCharacters(in: .whitespaces) }
        }
        while i < lines.count {
            let line = lines[i].trimmingCharacters(in: .whitespaces)
            i += 1
            if line.isEmpty { continue }
            if line.hasPrefix("```") || line.hasPrefix("~~~") {
                let fence = String(line.prefix { $0 == line.first })
                let start = i
                while i < lines.count && !lines[i].trimmingCharacters(in: .whitespaces).hasPrefix(fence) { i += 1 }
                blocks.append(.code(lines[start..<i].joined(separator: "\n")))
                i += 1
            } else if line.contains("|"), i < lines.count, lines[i].contains("|"),
                      cells(lines[i]).allSatisfy({ $0.wholeMatch(of: /:?-+:?/) != nil }) {
                i += 1
                var rows = [cells(line)]
                while i < lines.count, lines[i].contains("|") {
                    rows.append(cells(lines[i]))
                    i += 1
                }
                blocks.append(.table(rows))
            } else if let m = line.firstMatch(of: /^(#{1,6}) +(.+)/) {
                blocks.append(.heading(m.1.count, String(m.2)))
            } else if let m = line.firstMatch(of: /^([-*+]|[0-9]+[.)]) +(.+)/) {
                blocks.append(.bullet(m.1.count == 1 ? "•" : String(m.1), String(m.2)))
            } else if ["---", "***", "___"].contains(line) {
                blocks.append(.rule)
            } else if !line.hasPrefix("<!--convoke-") {
                blocks.append(.paragraph(line))
            }
        }
        return blocks
    }
}

private struct InlineReply: View {
    let value: AttributedString
    init(_ source: String) {
        var result = (try? AttributedString(markdown: source, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(source)
        for run in result.runs {
            if run.inlinePresentationIntent?.contains(.code) == true {
                result[run.range].font = .system(.callout, design: .monospaced)
                result[run.range].backgroundColor = ConvokeStyle.raised
            }
            if let link = run.link {
                if ["https", "http"].contains(link.scheme?.lowercased() ?? ""), link.host != nil {
                    result[run.range].underlineStyle = .single
                } else { result[run.range].link = nil }
            }
        }
        value = result
    }
    var body: some View {
        Text(value).lineSpacing(3).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
    }
}

struct ReplyBody: View, Equatable {
    let source: String
    nonisolated static func == (lhs: Self, rhs: Self) -> Bool { lhs.source == rhs.source }

    var body: some View {
        let blocks = ReplyBlock.parse(source)
        VStack(alignment: .leading, spacing: 10) {
            ForEach(blocks.indices, id: \.self) { index in
                switch blocks[index] {
                case .paragraph(let text): InlineReply(text)
                case .heading(let level, let text):
                    InlineReply(text).font(level == 1 ? .title2.bold() : .headline)
                        .padding(.top, index == 0 ? 0 : 5).accessibilityAddTraits(.isHeader)
                case .bullet(let marker, let text):
                    HStack(alignment: .firstTextBaseline, spacing: 9) {
                        Text(marker).accessibilityHidden(true)
                        InlineReply(text)
                    }.padding(.leading, 9)
                case .table(let rows): ReplyTable(rows: rows)
                case .code(let text):
                    ScrollView(.horizontal) {
                        Text(verbatim: text).font(.system(.footnote, design: .monospaced))
                            .textSelection(.enabled).padding(12)
                    }.background(ConvokeStyle.raised, in: .rect(cornerRadius: 10))
                case .rule: Divider()
                }
            }
        }
    }
}

private struct ReplyTable: View {
    let rows: [[String]]
    @Environment(\.dynamicTypeSize) private var size
    var body: some View {
        let columns = rows.map(\.count).max() ?? 1
        if columns <= 2 && !size.isAccessibilitySize {
            grid(columns, width: nil)
        } else {
            ScrollView(.horizontal) { grid(columns, width: 180) }
        }
    }

    private func grid(_ count: Int, width: CGFloat?) -> some View {
        VStack(spacing: 0) {
            ForEach(rows.indices, id: \.self) { row in
                if row > 0 { Divider() }
                HStack(spacing: 0) {
                    ForEach(0..<count, id: \.self) { col in
                        if col > 0 { Divider() }
                        InlineReply(col < rows[row].count ? rows[row][col] : "")
                            .font(row == 0 ? .subheadline.bold() : .subheadline)
                            .padding(9).frame(maxWidth: .infinity, alignment: .leading)
                            .frame(width: width)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityElement(children: .combine)
            }
        }.overlay(Rectangle().strokeBorder(.secondary.opacity(0.35), lineWidth: 1))
    }
}
