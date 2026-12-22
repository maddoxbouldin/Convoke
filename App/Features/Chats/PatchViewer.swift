import SwiftUI
import ConvokeDomain
import ConvokeRemote

struct PatchViewer: View {
    @Environment(\.dismiss) private var dismiss
    let bridge: DesktopBridge?
    let chatID: String
    let runID: String
    @State private var patches: [FilePatch]?
    @State private var issue: String?
    @State private var attempt = 0

    private func fetch(_ bridge: DesktopBridge) async throws -> [FilePatch] {
        for _ in 0..<12 {
            do { return try await bridge.changes(chatID: chatID, runID: runID) }
            catch DesktopConnectionError.busy { try await Task.sleep(for: .milliseconds(350)) }
        }
        throw DesktopConnectionError.busy
    }

    var body: some View {
        NavigationStack {
            Group {
                if let issue {
                    ContentUnavailableView {
                        Label("Changes unavailable", systemImage: "doc.badge.ellipsis")
                    } description: { Text(issue) } actions: {
                        Button("Try Again") { attempt += 1 }
                    }
                } else if let patches {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 14) {
                            ForEach(patches.indices, id: \.self) { index in
                                PatchSection(file: patches[index])
                            }
                        }.padding(.vertical)
                    }.privacySensitive()
                } else { ProgressView("Loading changes…") }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(ConvokeStyle.canvas)
            .navigationTitle("Changes").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() } }
        }
        .task(id: attempt) {
            issue = nil
            #if DEBUG && targetEnvironment(simulator)
            if ProcessInfo.processInfo.arguments.contains("-ReplyFixture") {
                patches = [FilePatch(name: "example.swift", action: "edited", patch: "@@ -3,2 +3,2 @@\n let title = name\n-let count = 1\n+let count = 2", truncated: false)]
                return
            }
            #endif
            guard let bridge, bridge.allowsFileDownloads else {
                issue = "Connect using the desktop’s HTTPS phone link to view source changes."
                return
            }
            do {
                let rows = try await fetch(bridge)
                try Task.checkCancellation()
                if rows.isEmpty { issue = "No patch was recorded for this turn." }
                else { patches = rows }
            } catch DesktopActionError.rejected {
                issue = "This chat requires desktop permissions to share code changes."
            } catch DesktopConnectionError.busy {
                issue = "The desktop is transferring another file. Retry when it finishes."
            } catch DesktopConnectionError.http(409) {
                issue = "Desktop permissions are disabled for this chat. Check Remote Control on the Mac."
            } catch DesktopConnectionError.http(404) {
                issue = "Update and restart Convoke desktop, or check whether this turn is still shared."
            } catch {
                if !Task.isCancelled { issue = "Check your connection and desktop permissions, then retry." }
            }
        }
    }
}

private struct PatchSection: View {
    let file: FilePatch
    private struct Line {
        let old, new, text: String
        let color: Color
    }

    private var lines: [Line] {
        var old = 0, new = 0
        var inHunk = false
        return file.patch.split(separator: "\n").compactMap { raw in
            if let h = raw.firstMatch(of: /^@@ -([0-9]{1,10})(?:,[0-9]+)? \+([0-9]{1,10})(?:,[0-9]+)? @@/) {
                old = Int(h.1) ?? 0
                new = Int(h.2) ?? 0
                inHunk = true
                return Line(old: "", new: "", text: String(raw), color: .secondary)
            }
            guard inHunk, let mark = raw.first, " +-".contains(mark) else { return nil }
            let add = mark == "+", remove = mark == "-"
            defer { if !add { old += 1 }; if !remove { new += 1 } }
            return Line(old: add ? "" : String(old), new: remove ? "" : String(new),
                        text: String(raw), color: add ? .green : remove ? .red : .clear)
        }
    }

    var body: some View {
        let rows = lines
        VStack(alignment: .leading, spacing: 0) {
            Label(file.name, systemImage: "doc.text").font(.subheadline.bold()).padding(12)
            if rows.isEmpty { Text("No line preview recorded.").padding(.horizontal) }
            LazyVStack(spacing: 0) {
                ForEach(rows.indices, id: \.self) { index in
                    let line = rows[index]
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(line.old).frame(minWidth: 30, alignment: .trailing).foregroundStyle(.secondary)
                        Text(line.new).frame(minWidth: 30, alignment: .trailing).foregroundStyle(.secondary)
                        Text(verbatim: line.text).textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(.horizontal, 6).padding(.vertical, 3)
                    .background(line.color.opacity(0.15))
                }
            }.font(.system(.caption, design: .monospaced))
            if file.truncated { Label("Partial patch", systemImage: "exclamationmark.triangle").padding(12) }
        }
    }
}
