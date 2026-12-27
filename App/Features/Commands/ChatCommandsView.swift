import ConvokeDomain
import SwiftUI

/// Reads the same chat snapshot as the transcript, including its in-flight turn.
struct ChatCommandsView: View {
    let session: ChatSession
    let chatID: String
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""
    @State private var showingLatest = true

    var body: some View {
        NavigationStack {
            Group {
                if let detail = session.transcript?.detail, detail.summary.id == chatID {
                    history(in: detail)
                } else {
                    ContentUnavailableView("Chat unavailable", systemImage: "lock")
                }
            }
            .navigationTitle("Command activity")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always),
                        prompt: "Find a file, status or exit code")
            .autocorrectionDisabled()
            .textInputAutocapitalization(.never)
        }
        .privacySensitive()
    }

    private func history(in detail: ChatDetail) -> some View {
        let term = search.trimmingCharacters(in: .whitespacesAndNewlines)
        let reports = CommandEntry.history(in: detail, matching: term)
        return VStack(spacing: 0) {
            if session.failed {
                Label("Updates paused. Showing last known activity.", systemImage: "wifi.slash")
                    .font(.footnote)
                    .foregroundStyle(ConvokeStyle.attention)
                    .padding()
            }
            if reports.isEmpty {
                if term.isEmpty {
                    ContentUnavailableView("No commands shared", systemImage: "terminal",
                        description: Text("Command activity from this chat will appear here."))
                } else {
                    ContentUnavailableView.search(text: term)
                }
            } else {
                ScrollViewReader { proxy in
                    List {
                        Text("This read-only history shows recent activity, newest first. The computer keeps command text and terminal output private.")
                            .font(.footnote)
                            .foregroundStyle(ConvokeStyle.muted)
                            .padding(.vertical, 6)
                            .id("latest")
                            .onAppear { showingLatest = true }
                            .onDisappear { showingLatest = false }
                        ForEach(reports) { entry in
                            CommandRow(entry: entry)
                        }
                    }
                    .listStyle(.plain)
                    .scrollDismissesKeyboard(.interactively)
                    .onChange(of: reports.first?.id) {
                        if showingLatest && term.isEmpty { proxy.scrollTo("latest", anchor: .top) }
                    }
                    .toolbar {
                        if !showingLatest {
                            ToolbarItem(placement: .topBarLeading) {
                                Button("Latest", systemImage: "arrow.up.to.line") {
                                    proxy.scrollTo("latest", anchor: .top)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

private struct CommandEntry: Identifiable {
    struct ID: Hashable {
        let message: String?
        let offset: Int
    }

    let id: ID
    let report: CommandReport
    let details: [String]

    var status: String { report.state.rawValue.capitalized }

    var summary: String {
        let time = report.reportedAt.map { $0.formatted(date: .abbreviated, time: .standard) }
        let header = ["Command", status, time].compactMap { $0 }.joined(separator: " · ")
        return ([header] + details).joined(separator: "\n")
    }

    static func history(in detail: ChatDetail, matching term: String) -> [Self] {
        var entries: [Self] = []
        func append(_ blocks: [ReplyBlock], message: String?) {
            var offset = 0
            for case .activity(let actions) in blocks {
                for action in actions {
                    guard let report = action.command else { continue }
                    let entry = Self(id: ID(message: message, offset: offset),
                                     report: report, details: action.details)
                    offset += 1
                    if term.isEmpty || entry.status.localizedStandardContains(term)
                        || entry.details.contains(where: { $0.localizedStandardContains(term) }) {
                        entries.append(entry)
                    }
                }
            }
        }

        for message in detail.messages where message.chatID == detail.summary.id && message.role == .assistant {
            append(message.blocks, message: message.id)
        }
        append(detail.pendingBlocks, message: nil)
        return Array(entries.reversed())
    }
}

private struct CommandRow: View {
    let entry: CommandEntry
    @State private var copied = false

    private var tint: Color {
        switch entry.report.state {
        case .failed, .denied: ConvokeStyle.attention
        case .running, .pending: ConvokeStyle.accent
        case .succeeded: ConvokeStyle.online
        default: ConvokeStyle.muted
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 8) {
                ViewThatFits(in: .horizontal) {
                    HStack {
                        status
                        timestamp
                    }
                    VStack(alignment: .leading) {
                        status
                        timestamp
                    }
                }
                Spacer(minLength: 0)
                Button {
                    UIPasteboard.general.string = entry.summary
                    copied = true
                } label: {
                    Image(systemName: copied ? "checkmark" : "doc.on.doc")
                        .frame(width: 44, height: 44)
                }
                .buttonStyle(.borderless)
                .foregroundStyle(ConvokeStyle.muted)
                .accessibilityLabel(copied ? "Copied" : "Copy command report")
                .task(id: copied) {
                    guard copied else { return }
                    try? await Task.sleep(for: .seconds(2))
                    if !Task.isCancelled { copied = false }
                }
            }
            if !entry.details.isEmpty {
                Text(verbatim: entry.details.joined(separator: "\n"))
                    .font(.system(.footnote, design: .monospaced))
                    .lineSpacing(4)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.bottom, 8)
            }
        }
    }

    private var status: some View {
        Label(entry.status, systemImage: "terminal")
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(tint)
    }

    @ViewBuilder private var timestamp: some View {
        if let date = entry.report.reportedAt {
            Text(date, format: .dateTime.month().day().hour().minute().second())
                .font(.caption.monospacedDigit())
                .foregroundStyle(ConvokeStyle.muted)
        }
    }
}
