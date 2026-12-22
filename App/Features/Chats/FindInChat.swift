import ConvokeDomain
import SwiftUI

struct MessageJump: Equatable {
    let id: String
    let request = UUID()
}

// Search only the messages that the desktop sent for this thread. No second
// network reader or persistent copy of chat text is needed.
struct FindInChat: View {
    let messages: [ChatMessage]
    let choose: (String) -> Void
    @State private var query = ""
    @State private var results: [Match] = []
    @State private var finished = ""

    private struct Match: Sendable, Identifiable {
        let id: String
        let user: Bool
        let before: String
        let term: String
        let after: String
    }

    var body: some View {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        List {
            if !term.isEmpty && finished == term {
                ForEach(results) { match in
                    Button {
                        choose(match.id)
                    } label: {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(match.user ? "You" : "Assistant")
                                .font(.caption.weight(.medium))
                                .foregroundStyle(ConvokeStyle.muted)
                            (Text(verbatim: match.before) +
                             Text(verbatim: match.term).bold().foregroundColor(ConvokeStyle.accent) +
                             Text(verbatim: match.after))
                                .font(.body)
                                .lineLimit(3)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.vertical, 6)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .privacySensitive()
                }
            }
        }
        .listStyle(.plain)
        .scrollDismissesKeyboard(.interactively)
        .overlay {
            if term.isEmpty {
                ContentUnavailableView("Find a message", systemImage: "text.magnifyingglass",
                    description: Text("Search the messages loaded in this chat."))
            } else if finished != term {
                ProgressView()
            } else if results.isEmpty {
                ContentUnavailableView.search(text: term)
            }
        }
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always),
                    prompt: "Find in chat")
        .navigationTitle("Find in chat")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: term) {
            guard !term.isEmpty else { results = []; finished = ""; return }
            do {
                try await Task.sleep(for: .milliseconds(160))
                let matches = try await Self.search(messages, for: term)
                try Task.checkCancellation()
                results = matches
                finished = term
            } catch { /* Search was superseded. */ }
        }
    }

    private nonisolated static func search(_ messages: [ChatMessage], for term: String) async throws -> [Match] {
        var matches: [Match] = []
        for message in messages.reversed() {
            try Task.checkCancellation()
            let text = message.text
            guard let range = text.localizedStandardRange(of: term) else { continue }
            let start = text.index(range.lowerBound, offsetBy: -34, limitedBy: text.startIndex) ?? text.startIndex
            let end = text.index(range.upperBound, offsetBy: 76, limitedBy: text.endIndex) ?? text.endIndex
            let left = (start == text.startIndex ? "" : "…") + String(text[start..<range.lowerBound])
            let right = String(text[range.upperBound..<end]) + (end == text.endIndex ? "" : "…")
            matches.append(Match(id: message.id, user: message.role == .user,
                                 before: String(left).replacingOccurrences(of: "\n", with: " "),
                                 term: String(text[range]),
                                 after: String(right).replacingOccurrences(of: "\n", with: " ")))
        }
        return matches
    }
}
