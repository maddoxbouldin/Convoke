import ConvokeDomain
import SwiftUI

struct AgentInbox: View {
    let items: [InboxItem]
    let loading: Bool
    let notice: String?
    let refresh: @MainActor @Sendable () async -> Void
    let open: (InboxItem) -> Void

    @State private var query = ""
    @State private var deviceID: UUID?
    @State private var section: InboxItem.Section?
    @State private var collapsed: Set<InboxItem.Section> = [.settled, .snoozed]
    @AppStorage(InboxSnoozes.key) private var snoozeData = Data()

    init(items: [InboxItem], loading: Bool = false, notice: String? = nil,
         refresh: @escaping @MainActor @Sendable () async -> Void, open: @escaping (InboxItem) -> Void) {
        self.items = items
        self.loading = loading
        self.notice = notice
        self.refresh = refresh
        self.open = open
    }

    private var filtering: Bool {
        section != nil || deviceID != nil || !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var devices: [InboxItem] {
        var seen = Set<UUID>()
        return items.filter { seen.insert($0.deviceID).inserted }
            .sorted { $0.deviceName.localizedStandardCompare($1.deviceName) == .orderedAscending }
    }

    var body: some View {
        TimelineView(.everyMinute) { context in
            let snoozes = InboxSnoozes.decode(snoozeData)
            let groups = InboxItem.grouped(items, snoozes: snoozes, now: context.date,
                                           deviceID: deviceID, section: section, query: query)
            List {
                if let notice {
                    Label(notice, systemImage: "exclamationmark.circle")
                        .font(.subheadline)
                        .foregroundStyle(ConvokeStyle.attention)
                        .listRowBackground(ConvokeStyle.panel)
                }
                if groups.isEmpty {
                    placeholder
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                }
                ForEach(InboxItem.Section.allCases, id: \.self) { group in
                    if let rows = groups[group] {
                        inboxSection(group, rows: rows, snoozes: snoozes, now: context.date)
                    }
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(ConvokeStyle.canvas)
            .scrollDismissesKeyboard(.interactively)
            .refreshable { await refresh() }
        }
        .navigationTitle("Inbox")
        .searchable(text: $query, prompt: "Search chats, projects, computers")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                filters
            }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            if section != nil || deviceID != nil {
                activeFilters
            }
        }
    }

    private func inboxSection(_ group: InboxItem.Section, rows: [InboxItem],
                              snoozes: InboxSnoozes, now: Date) -> some View {
        let expanded = filtering || !collapsed.contains(group)
        return Section {
            if expanded {
                ForEach(rows) { item in
                    row(item, deadline: snoozes.deadline(for: item.id, now: now), now: now)
                }
            }
        } header: {
            Button {
                if expanded { collapsed.insert(group) } else { collapsed.remove(group) }
            } label: {
                HStack(spacing: 8) {
                    Text(group.rawValue)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(ConvokeStyle.text)
                    Text(rows.count, format: .number)
                        .font(.caption.weight(.semibold).monospacedDigit())
                        .foregroundStyle(group == .attention ? ConvokeStyle.attention : ConvokeStyle.muted)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(ConvokeStyle.raised, in: Capsule())
                    Spacer(minLength: 0)
                    if !filtering {
                        Image(systemName: expanded ? "chevron.down" : "chevron.forward")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(ConvokeStyle.muted)
                    }
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(filtering)
            .accessibilityValue(expanded ? "Expanded" : "Collapsed")
            .accessibilityAddTraits(.isHeader)
            .textCase(nil)
        }
    }

    private func row(_ item: InboxItem, deadline: Date?, now: Date) -> some View {
        Button { open(item) } label: {
            InboxRow(item: item, deadline: deadline, now: now)
        }
        .buttonStyle(.plain)
        .listRowBackground(ConvokeStyle.canvas)
        .listRowSeparatorTint(ConvokeStyle.line)
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button {
                snooze(item, until: deadline == nil ? Date.now.addingTimeInterval(3600) : nil)
            } label: {
                Label(deadline == nil ? "1 hour" : "Unsnooze",
                      systemImage: deadline == nil ? "clock" : "bell")
            }
            .tint(ConvokeStyle.accent)
        }
        .contextMenu {
            Button { open(item) } label: { Label("Open chat", systemImage: "bubble.left") }
            if deadline != nil {
                Button { snooze(item, until: nil) } label: { Label("Unsnooze", systemImage: "bell") }
            }
            Menu {
                Button("For 1 hour") { snooze(item, until: Date.now.addingTimeInterval(3600)) }
                Button("Until tomorrow at 9 AM") {
                    let calendar = Calendar.current
                    if let tomorrow = calendar.date(byAdding: .day, value: 1, to: .now),
                       let morning = calendar.date(bySettingHour: 9, minute: 0, second: 0, of: tomorrow) {
                        snooze(item, until: morning)
                    }
                }
                Button("For 1 week") {
                    snooze(item, until: Calendar.current.date(byAdding: .day, value: 7, to: .now))
                }
            } label: {
                Label("Snooze on iPhone", systemImage: "clock")
            }
        }
    }

    private func snooze(_ item: InboxItem, until date: Date?) {
        guard items.contains(where: { $0.id == item.id }) else { return }
        var snoozes = InboxSnoozes.decode(snoozeData)
        snoozes.set(date, for: item.id)
        if let data = try? JSONEncoder().encode(snoozes) { snoozeData = data }
    }

    private var filters: some View {
        Menu {
            Picker("Status", selection: $section) {
                Text("All statuses").tag(nil as InboxItem.Section?)
                ForEach(InboxItem.Section.allCases, id: \.self) { group in
                    Text(group.rawValue).tag(Optional(group))
                }
            }
            if devices.count > 1 || deviceID != nil {
                Picker("Computer", selection: $deviceID) {
                    Text("All computers").tag(nil as UUID?)
                    ForEach(devices) { item in
                        Text(verbatim: item.deviceName).tag(Optional(item.deviceID))
                    }
                }
            }
        } label: {
            Label("Filter inbox", systemImage: section == nil && deviceID == nil
                  ? "line.3.horizontal.decrease.circle" : "line.3.horizontal.decrease.circle.fill")
        }
        .tint(ConvokeStyle.accent)
    }

    private var activeFilters: some View {
        HStack {
            if let section { Text(section.rawValue) }
            if let deviceID {
                if section != nil { Text("·") }
                Text(verbatim: items.first { $0.deviceID == deviceID }?.deviceName ?? "Unavailable computer")
                    .privacySensitive()
            }
            Spacer(minLength: 4)
            Button("Clear") {
                deviceID = nil
                section = nil
            }
            .foregroundStyle(ConvokeStyle.accent)
            .frame(minWidth: 44, minHeight: 44)
            .accessibilityLabel("Clear inbox filters")
        }
        .font(.subheadline.weight(.medium))
        .lineLimit(2)
        .foregroundStyle(ConvokeStyle.muted)
        .padding(.horizontal, 18)
        .background(ConvokeStyle.panel)
    }

    @ViewBuilder private var placeholder: some View {
        if loading {
            ProgressView("Checking computers…")
                .tint(ConvokeStyle.accent)
                .frame(maxWidth: .infinity, minHeight: 180)
        } else if filtering {
            ContentUnavailableView {
                Label("No matching chats", systemImage: "magnifyingglass")
            } description: {
                Text("Try a different search or clear the filters.")
            } actions: {
                Button("Clear search and filters") {
                    query = ""
                    deviceID = nil
                    section = nil
                }
            }
        } else {
            ContentUnavailableView("No shared chats", systemImage: "tray",
                                   description: Text("Share a chat from a connected computer, then pull to refresh."))
        }
    }
}

extension InboxSnoozes {
    static let key = "desktop.inboxSnoozes.v1"

    fileprivate static func decode(_ data: Data) -> Self {
        (try? JSONDecoder().decode(Self.self, from: data)) ?? Self()
    }

    @MainActor static var current: Self {
        decode(UserDefaults.standard.data(forKey: key) ?? Data())
    }

    @MainActor static func forget(_ deviceID: UUID) {
        let defaults = UserDefaults.standard
        guard let data = defaults.data(forKey: key) else { return }
        var snoozes = decode(data)
        snoozes.remove(deviceID: deviceID)
        defaults.set(try? JSONEncoder().encode(snoozes), forKey: key)
    }
}
