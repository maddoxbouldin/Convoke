import Foundation

/// Monochrome VT screen. Escape sequences update the grid or are discarded.
/// Terminal output never becomes HTML, a URL, a clipboard write or an action.
struct PhoneTerminalScreen {
    private enum Mode { case text, escape, csi, controlString, terminator, charset }
    private var mode = Mode.text
    private var code = ""
    private let columns = 80, rows = 24
    private var history: [String] = []
    private var lines = Array(repeating: [Unicode.Scalar](), count: 24)
    private var row = 0, column = 0
    private var saved = (0, 0)

    mutating func write(_ output: String) {
        for ch in output.unicodeScalars {
            switch mode {
            case .text:
                switch ch.value {
                case 27: mode = .escape
                case 8: column = max(0, column - 1)
                case 9: column = min(columns - 1, (column / 8 + 1) * 8)
                case 10, 11, 12: advance()
                case 13: column = 0
                case 0...31, 127...159: continue
                default:
                    if column >= columns { column = 0; advance() }
                    if lines[row].count <= column {
                        lines[row].append(contentsOf: repeatElement(" ", count: column + 1 - lines[row].count))
                    }
                    lines[row][column] = ch
                    column += 1
                }
            case .escape:
                mode = .text
                switch ch {
                case "[": code = ""; mode = .csi
                case "]", "P", "X", "^", "_": mode = .controlString
                case "(", ")", "*", "+": mode = .charset
                case "7": saved = (row, column)
                case "8": (row, column) = saved
                case "c": self = Self()
                default: break
                }
            case .charset: mode = .text
            case .csi:
                if (64...126).contains(ch.value) {
                    apply(ch)
                    mode = .text
                } else if code.utf8.count < 64 {
                    code.unicodeScalars.append(ch)
                } else { mode = .text }
            case .controlString:
                if ch.value == 7 { mode = .text }
                if ch.value == 27 { mode = .terminator }
            case .terminator: mode = ch == "\\" ? .text : .controlString
            }
        }
    }

    private func string(_ line: [Unicode.Scalar]) -> String {
        String(String.UnicodeScalarView(line))
    }

    var text: String {
        let last = max(row, lines.lastIndex(where: { !$0.isEmpty }) ?? 0)
        return (history + lines[...last].map(string)).joined(separator: "\n")
    }

    private mutating func advance() {
        if row < rows - 1 { row += 1; return }
        history.append(string(lines.removeFirst()))
        if history.count > 512 { history.removeFirst(64) }
        lines.append([])
    }

    private mutating func apply(_ operation: Unicode.Scalar) {
        guard code.first != "?" else { return }
        let args = code.split(separator: ";", omittingEmptySubsequences: false)
            .map { min(999, max(0, Int($0) ?? 0)) }
        let arg = args.first ?? 0
        let distance = max(1, arg)
        switch operation {
        case "A": row = max(0, row - distance)
        case "B": row = min(rows - 1, row + distance)
        case "C": column = min(columns - 1, column + distance)
        case "D": column = max(0, column - distance)
        case "G": column = min(columns - 1, distance - 1)
        case "H", "f":
            row = min(rows - 1, distance - 1)
            column = min(columns - 1, max(0, (args.dropFirst().first ?? 1) - 1))
        case "s": saved = (row, column)
        case "u": (row, column) = saved
        case "K": clearLine(arg)
        case "J":
            if arg == 3 { history.removeAll(); return }
            clearLine(arg)
            for index in lines.indices where arg == 2 || (arg == 0 && index > row) || (arg == 1 && index < row) {
                lines[index] = []
            }
        case "X":
            for index in column..<min(columns, column + distance) where index < lines[row].count {
                lines[row][index] = " "
            }
        default: break
        }
    }

    private mutating func clearLine(_ arg: Int) {
        switch arg {
        case 0: lines[row] = Array(lines[row].prefix(column))
        case 1:
            for index in 0..<min(column + 1, lines[row].count) { lines[row][index] = " " }
        case 2: lines[row] = []
        default: break
        }
    }
}
