import SwiftUI
import ConvokeDomain
import ConvokeRemote

struct ReplyHeader: View {
    let turn: ReplyTurn?

    private var metadata: String {
        var parts = [turn?.modelDisplay?.model, turn?.modelDisplay?.reasoning].compactMap { $0 }.filter { !$0.isEmpty }
        if let totals = turn?.tokenTotals {
            let count = (totals.main ?? 0) + (totals.workers ?? 0)
            if count > 0 {
                let prefix = totals.mainApproximate == true || totals.workersApproximate == true ? "≈" : ""
                parts.append(prefix + count.formatted(.number.notation(.compactName).precision(.fractionLength(0...1))) + " tokens")
            }
        }
        return parts.joined(separator: " · ")
    }

    private var duration: String? {
        func date(_ text: String?) -> Date? {
            guard let text else { return nil }
            return (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(text)) ??
                (try? Date.ISO8601FormatStyle().parse(text))
        }
        guard let start = date(turn?.createdAt), let end = date(turn?.finishedAt), end >= start else { return nil }
        let seconds = Int(end.timeIntervalSince(start))
        return "Worked for " + (seconds >= 60 ? "\(seconds / 60)m " : "") + "\(seconds % 60)s"
    }

    private var activity: [String] {
        (turn?.events ?? []).compactMap { event in
            switch event.type {
            case "assistant_commentary": event.text
            case "command_activity": event.status == "started" ? nil : "Ran a command"
            case "web_search_activity": "Searched the web"
            case "workspace_file": event.path
            case "computer_activity": event.title
            case "mcp_tool_activity": "Used a tool"
            default: nil
            }
        }
    }

    var body: some View {
        let provider = turn?.modelDisplay?.provider ?? "Convoke"
        let name = provider.lowercased()
        let icon = name.contains("codex") ? "codex" : name.contains("claude") ? "anthropic" : name
        let events = activity
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 7) {
                if let logo = UIImage(named: "provider-" + icon) {
                    Image(uiImage: logo).renderingMode(icon == "codex" ? .template : .original)
                        .resizable().scaledToFit().frame(width: 18, height: 18)
                        .alignmentGuide(.firstTextBaseline) { $0[.bottom] - 3 }.accessibilityHidden(true)
                } else { Image(systemName: "bubble.left").accessibilityHidden(true) }
                Text(provider.isEmpty ? "Convoke" : provider).fontWeight(.semibold).layoutPriority(1)
                if !metadata.isEmpty { Text(metadata).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
            }
            .font(.subheadline).accessibilityElement(children: .combine)
            if !events.isEmpty {
                DisclosureGroup {
                    VStack(alignment: .leading, spacing: 9) {
                        ForEach(events.indices, id: \.self) { i in
                            Text(events[i]).font(.footnote)
                        }
                    }.frame(maxWidth: .infinity, alignment: .leading).padding(.bottom, 8)
                } label: {
                    Text(duration ?? "Activity").font(.subheadline.weight(.semibold)).frame(minHeight: 44)
                }.foregroundStyle(.secondary).tint(Color.secondary)
            } else if let duration {
                Text(duration).font(.subheadline.weight(.semibold)).foregroundStyle(.secondary).padding(.vertical, 6)
            }
        }
    }
}

struct ChangeCard: View {
    let turn: ReplyTurn
    let chatID: String
    let bridge: DesktopBridge?
    @State private var showing = false
    @State private var expanded = false
    @Environment(\.colorScheme) private var scheme

    private func counts(_ items: [ReplyTurn.Change]) -> some View {
        HStack(spacing: 7) {
            if items.allSatisfy({ $0.added != nil && $0.removed != nil }) {
                Text("+" + items.reduce(0.0) { $0 + Double($1.added ?? 0) }.formatted()).foregroundStyle(scheme == .dark ? Color(red: 0.48, green: 0.82, blue: 0.64) : Color(red: 0.05, green: 0.43, blue: 0.24))
                Text("−" + items.reduce(0.0) { $0 + Double($1.removed ?? 0) }.formatted()).foregroundStyle(scheme == .dark ? Color(red: 1, green: 0.61, blue: 0.57) : Color(red: 0.73, green: 0.12, blue: 0.16))
            } else { Text(items.last?.action ?? "").foregroundStyle(.secondary) }
        }.font(.footnote.monospacedDigit())
    }

    var body: some View {
        let items = turn.changes
        let groups = Dictionary(grouping: items, by: \.path)
        if !items.isEmpty {
            VStack(spacing: 0) {
                HStack {
                    Image(systemName: "doc.text").foregroundStyle(.secondary)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(groups.count == 1 ? "1 file changed" : "\(groups.count) files changed").fontWeight(.semibold)
                        counts(items)
                    }
                    Spacer()
                    Button("View changes") { showing = true }
                        .buttonStyle(.bordered).controlSize(.small).tint(.primary)
                        .frame(minHeight: 44)
                }.padding(10).background(.secondary.opacity(0.07))
                ForEach(Array(groups.keys.sorted().prefix(expanded ? groups.count : 3)), id: \.self) { name in
                    Divider()
                    HStack {
                        Text(verbatim: name).lineLimit(2).truncationMode(.middle)
                        Spacer()
                        counts(groups[name] ?? [])
                    }.padding(11)
                }
                if groups.count > 3 {
                    Divider()
                    let count = groups.count - 3
                    Button {
                        expanded.toggle()
                    } label: {
                        HStack {
                            Text(expanded ? "Show fewer files" : "Show \(count) more " + (count == 1 ? "file" : "files"))
                            Image(systemName: expanded ? "chevron.up" : "chevron.right").font(.caption)
                        }.frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).padding(.horizontal, 11)
                    }.buttonStyle(.plain).foregroundStyle(.secondary)
                }
            }
            .font(.subheadline)
            .background(.secondary.opacity(0.055), in: .rect(cornerRadius: 12))
            .clipShape(.rect(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(.secondary.opacity(0.24)))
            .sheet(isPresented: $showing) {
                PatchViewer(bridge: bridge, chatID: chatID, runID: turn.id)
            }
        }
    }
}
