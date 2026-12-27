import Foundation

/// An activity entry is a report about a file, never a path the client can open.
public struct ReportedFile: Equatable, Sendable {
    public let name, action: String
    public let added, removed: Int?
    public let isChange: Bool

    public init(name: String, action: String, added: Int? = nil, removed: Int? = nil, completed: Bool = false) {
        self.name = name
        self.action = action
        self.added = added
        self.removed = removed
        isChange = completed && ["created", "edited", "renamed", "deleted"].contains(action)
    }
}

/// A read-only excerpt. The desktop may have truncated the message.
public struct SharedPatch: Equatable, Sendable {
    public enum Kind: Equatable, Sendable { case addition, deletion, header, context }
    public struct Line: Sendable, Equatable {
        public let text: String
        public let kind: Kind
    }

    public let name: String
    public let lines: [Line]
    public let added, removed: Int

    public static func inMessage(_ text: String) -> [Self] {
        guard text.contains("@@ ") || text.contains("--- ") || text.contains("```") || text.contains("~~~") else { return [] }
        if text.hasPrefix("diff --git ") || text.hasPrefix("--- ") || text.hasPrefix("@@ ") {
            return parse(text)
        }
        return ReplyMarkdown.parse(text).flatMap { block -> [Self] in
            guard case let .code(language, source) = block else { return [] }
            let explicit = ["diff", "patch"].contains(language.lowercased())
            guard explicit || source.hasPrefix("diff --git ") || source.hasPrefix("--- ") else { return [] }
            return parse(source, allowFragment: explicit)
        }
    }

    public static func parse(_ text: String, allowFragment: Bool = false) -> [Self] {
        let rows = text.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var result: [Self] = []
        var name = "Diff excerpt"
        var lines: [Line] = []
        var additions = 0, deletions = 0
        var hunk = allowFragment
        var hasRange = false
        var remainingOld = 0, remainingNew = 0

        func finish() {
            if additions + deletions > 0 {
                result.append(Self(name: name, lines: lines, added: additions, removed: deletions))
            }
            name = "Diff excerpt"
            lines = []
            additions = 0
            deletions = 0
            hunk = false
            hasRange = false
            remainingOld = 0
            remainingNew = 0
        }
        func count(_ field: Substring) -> Int {
            let parts = field.split(separator: ",")
            guard parts.count == 2 else { return 1 }
            return max(0, Int(parts[1]) ?? 0)
        }

        var i = 0
        while i < rows.count {
            let row = rows[i]
            i += 1
            if row.hasPrefix("diff --git ") {
                finish()
                continue
            }
            if row.hasPrefix("--- "), i < rows.count, rows[i].hasPrefix("+++ "),
               remainingOld <= 0 && remainingNew <= 0 {
                if !lines.isEmpty { finish() }
                let old = row.dropFirst(4).prefix { $0 != "\t" }
                let new = rows[i].dropFirst(4).prefix { $0 != "\t" }
                let path = new == "/dev/null" ? old : new
                if !path.isEmpty {
                    name = String(path.hasPrefix("a/") || path.hasPrefix("b/") ? path.dropFirst(2) : path)
                }
                i += 1
                hunk = true
                continue
            }
            if row.hasPrefix("@@ ") {
                let parts = row.split(separator: " ")
                guard parts.count >= 4, parts[1].first == "-", parts[2].first == "+", parts[3] == "@@" else { continue }
                hunk = true
                hasRange = true
                remainingOld = count(parts[1])
                remainingNew = count(parts[2])
                lines.append(Line(text: row, kind: .header))
                continue
            }
            guard hunk else { continue }
            if hasRange && remainingOld <= 0 && remainingNew <= 0 && !row.hasPrefix("\\") { continue }
            let kind: Kind
            switch row.first {
            case "+": kind = .addition; additions += 1; remainingNew -= 1
            case "-": kind = .deletion; deletions += 1; remainingOld -= 1
            case " ": kind = .context; remainingOld -= 1; remainingNew -= 1
            case "\\": kind = .context
            default: continue
            }
            lines.append(Line(text: row, kind: kind))
        }
        finish()
        return result
    }
}
