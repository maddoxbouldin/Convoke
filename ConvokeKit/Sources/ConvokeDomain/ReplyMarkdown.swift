import Foundation

/// Block structure shared by completed and streaming replies. Inline formatting
/// stays with the platform renderer, and fenced code is always literal.
public enum ReplyMarkdown: Equatable, Sendable {
    case prose(String)
    case heading(Int, String)
    case code(String, String)
    case table([[String]])
    case quote(String)
    case list([String], start: Int?)
    case rule

    public static func parse(_ source: String) -> [Self] {
        let lines = source.replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n").components(separatedBy: "\n")
        var output: [Self] = []
        var paragraph: [String] = []
        var index = 0
        func flush() {
            if !paragraph.isEmpty {
                output.append(.prose(paragraph.joined(separator: "\n")))
                paragraph.removeAll(keepingCapacity: true)
            }
        }
        func marker(_ i: Int) -> String { lines[i].trimmingCharacters(in: .whitespaces) }
        func tableStart(_ i: Int) -> Bool {
            guard i + 1 < lines.count, lines[i].contains("|"), lines[i + 1].contains("---"),
                  lines[i + 1].contains("|") else { return false }
            let divider = cells(marker(i + 1))
            guard (2...32).contains(divider.count), divider.allSatisfy({ cell in
                var part = cell[...]
                if part.first == ":" { part = part.dropFirst() }
                if part.last == ":" { part = part.dropLast() }
                return part.count >= 3 && part.allSatisfy { $0 == "-" }
            }) else { return false }
            return cells(marker(i)).count == divider.count
        }
        while index < lines.count {
            let line = marker(index)
            let current = index
            index += 1
            guard let first = line.first else { flush(); continue }
            let prefix = line.prefix { $0 == first }
            if (first == "`" || first == "~") && prefix.count >= 3 {
                flush()
                let info = line.dropFirst(prefix.count).split(whereSeparator: { $0.isWhitespace }).first
                let start = index
                while index < lines.count {
                    let end = marker(index)
                    if end.count >= prefix.count && end.allSatisfy({ $0 == first }) { break }
                    index += 1
                }
                output.append(.code(info.map { String($0.prefix(40)) } ?? "", lines[start..<index].joined(separator: "\n")))
                if index < lines.count { index += 1 }
            } else if first == "#", prefix.count <= 6, line.dropFirst(prefix.count).first?.isWhitespace == true {
                flush()
                output.append(.heading(prefix.count, line.dropFirst(prefix.count).trimmingCharacters(in: .whitespaces)))
            } else if "-*_".contains(first), prefix.count >= 3, prefix.count == line.count {
                flush()
                output.append(.rule)
            } else if first == ">" {
                flush()
                var quoted = [line.dropFirst().trimmingCharacters(in: .whitespaces)]
                while index < lines.count, marker(index).first == ">" {
                    quoted.append(marker(index).dropFirst().trimmingCharacters(in: .whitespaces))
                    index += 1
                }
                output.append(.quote(quoted.joined(separator: "\n")))
            } else if let entry = listItem(line) {
                flush()
                var items = [entry.text]
                while index < lines.count, let next = listItem(marker(index)), (entry.number == nil) == (next.number == nil) {
                    items.append(next.text)
                    index += 1
                }
                output.append(.list(items, start: entry.number))
            } else if tableStart(current) {
                flush()
                let headers = cells(line)
                var rows = [headers]
                index += 1
                while index < lines.count, lines[index].contains("|"), !tableStart(index) {
                    let next = marker(index)
                    guard !next.hasPrefix(">"), !next.hasPrefix("# "), listItem(next) == nil,
                          !next.hasPrefix("```"), !next.hasPrefix("~~~") else { break }
                    var row = cells(next)
                    guard row.count > 1 && row.count <= headers.count else { break }
                    row.append(contentsOf: repeatElement("", count: headers.count - row.count))
                    rows.append(row)
                    index += 1
                }
                output.append(.table(rows))
            } else {
                paragraph.append(lines[current])
            }
        }
        flush()
        return output
    }

    private static func listItem(_ line: String) -> (number: Int?, text: String)? {
        guard let split = line.firstIndex(where: { $0.isWhitespace }) else { return nil }
        let token = line[..<split]
        let number: Int?
        if token == "-" || token == "*" || token == "+" {
            number = nil
        } else {
            guard token.last == "." || token.last == ")", token.count <= 10,
                  token.dropLast().allSatisfy({ $0.isNumber }), let value = Int(token.dropLast()) else { return nil }
            number = value
        }
        return (number, line[split...].trimmingCharacters(in: .whitespaces))
    }

    private static func cells(_ line: String) -> [String] {
        var input = line[...]
        if input.first == "|" { input = input.dropFirst() }
        var values: [String] = []
        var buffer = ""
        var code = 0
        while let char = input.popFirst() {
            if char == "\\", input.first == "|" {
                buffer.append("|")
                input = input.dropFirst()
            } else if char == "`" {
                let ticks = input.prefix { $0 == "`" }
                let count = ticks.count + 1
                if code == 0 { code = count } else if count == code { code = 0 }
                buffer.append(char)
                buffer.append(contentsOf: ticks)
                input = input.dropFirst(count - 1)
            } else if char == "|" && code == 0 {
                values.append(buffer.trimmingCharacters(in: .whitespaces))
                buffer = ""
            } else {
                buffer.append(char)
            }
        }
        if !buffer.isEmpty { values.append(buffer.trimmingCharacters(in: .whitespaces)) }
        return values
    }
}
