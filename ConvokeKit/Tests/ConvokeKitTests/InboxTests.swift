import ConvokeDomain
import Foundation
import Testing

private func inboxItem(_ status: String = "idle", sidebar: String? = nil,
                       approval: Bool = false, unsent: Bool = false, uncertain: Bool = false,
                       time: String = "2026-01-02T03:04:05.000Z") -> InboxItem {
    let chat = ChatSummary(id: "shared", title: "Example changes", status: status, updatedAt: time,
                           project: DesktopProject(id: "project", name: "Beacon"))
    return InboxItem(deviceID: UUID(), deviceName: "Studio", chat: chat, provider: "Example model",
                     needsApproval: approval, unsent: unsent, uncertain: uncertain, sidebarStatus: sidebar)
}

@Test func inboxUsesSidebarForWorkersWithoutGrantingApproval() {
    let pending = inboxItem("running", sidebar: "waiting_for_input")
    #expect(pending.status == .input)
    #expect(inboxItem("completed", sidebar: "waiting_for_input").status.section == .attention)
    #expect(pending.status.section == .attention)
    #expect(!pending.needsApproval)
    #expect(pending.chat.status == "running")
    #expect(inboxItem("running", sidebar: "waiting_for_input", approval: true).status == .approval)
    #expect(inboxItem("idle", sidebar: "running").status.section == .working)
    #expect(inboxItem("waiting_for_input").status.section == .attention)
    #expect(inboxItem("failed").status.section == .attention)
    #expect(inboxItem("cancelled").status == .cancelled)
    #expect(inboxItem("completed").status.section == .settled)
    #expect(inboxItem("completed", sidebar: "unread").status == .unread)
    #expect(inboxItem("future_status").status == .unknown)
}

@Test func inboxSeparatesAmbiguousDeliveryFromDrafts() {
    let ambiguous = inboxItem(unsent: true, uncertain: true)
    #expect(ambiguous.status == .uncertain)
    #expect(ambiguous.status.section == .attention)
    #expect(inboxItem(unsent: true).status.section == .unsent)
    #expect(inboxItem("running", unsent: true).status.section == .working)
}

@Test func inboxSearchAndTimeParsing() throws {
    let item = inboxItem("running")
    #expect(item.matches("studio  BEACON changes model working"))
    #expect(!item.matches("studio unrelated"))
    let date = try #require(item.updatedAt)
    #expect(inboxItem(time: "2026-01-02T03:04:05Z").updatedAt == date)
    #expect(inboxItem(time: "2026-01-02T04:04:05+01:00").updatedAt == date)
    #expect(inboxItem(time: "").updatedAt == nil)
}

@Test func snoozesExpireAndCanBeRemovedPerComputer() throws {
    let first = inboxItem()
    let second = inboxItem()
    #expect(first.id != second.id)
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let later = now.addingTimeInterval(3600)
    var store = InboxSnoozes()
    store.set(later, for: first.id, now: now)
    #expect(store.deadline(for: second.id, now: now) == nil)
    store.set(later, for: second.id, now: now)
    let data = try JSONEncoder().encode(store)
    #expect(!String(decoding: data, as: UTF8.self).contains(first.chat.title))
    var restored = try JSONDecoder().decode(InboxSnoozes.self, from: data)
    #expect(restored.deadline(for: first.id, now: now) == later)
    #expect(restored.deadline(for: first.id, now: later) == nil)
    restored.remove(deviceID: first.deviceID)
    #expect(restored.deadline(for: first.id, now: now) == nil)
    #expect(restored.deadline(for: second.id, now: now) == later)
    restored.set(nil, for: second.id, now: now)
    #expect(restored.deadline(for: second.id, now: now) == nil)
}


@Test func inboxOrdersAcrossMachinesAndPreservesSearchScope() throws {
    let older = inboxItem("running", time: "2026-01-02T03:04:05Z")
    let newer = inboxItem("running", time: "2026-01-02T03:04:06Z")
    let dated = try #require(newer.updatedAt)
    let missing = inboxItem("running", time: "")
    let rows = [missing, older, newer]
    var snoozes = InboxSnoozes()
    let sorted = InboxItem.grouped(rows, snoozes: snoozes, now: dated)
    #expect(sorted[.working] == [newer, older, missing])
    snoozes.set(dated.addingTimeInterval(120), for: older.id, now: dated)
    snoozes.set(dated.addingTimeInterval(60), for: newer.id, now: dated)
    let snoozed = InboxItem.grouped(rows, snoozes: snoozes, now: dated)
    #expect(snoozed[.snoozed] == [newer, older])
    #expect(snoozed[.working] == [missing])
    let scoped = InboxItem.grouped(rows, snoozes: snoozes, now: dated.addingTimeInterval(60),
                                   deviceID: newer.deviceID, section: .working, query: "changes")
    #expect(scoped[.working] == [newer])
    #expect(scoped[.snoozed] == nil)
}
