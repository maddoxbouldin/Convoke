import ConvokeRemote
import SwiftUI

private struct TerminalRequest: Encodable, Sendable {
    var id: String?
    var offset: Int?
    var sequence: Int?
    var text: String?
}

private struct TerminalResponse: Decodable, Sendable {
    let id: String?
    let status: String
    let title: String?
    let output: String?
    let nextOffset: Int?
    let sequence: Int?
    let truncated: Bool?
    let previewPort: Int?
    let exitCode: Int?
}

struct PhoneTerminalView: View {
    let bridge: DesktopBridge
    let chatID: String

    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @State private var terminal: TerminalResponse?
    @State private var screen = PhoneTerminalScreen()
    @State private var transcript = ""
    @State private var draft = ""
    @State private var hiddenInput = false
    @State private var reading = false
    @State private var writing = false
    @State private var failed = false
    @State private var confirmClose = false
    @State private var previewing = false
    @State private var truncated = false
    @State private var following = true
    @FocusState private var focused: Bool

    var body: some View {
        VStack(spacing: 0) {
            if failed {
                Label("Connection lost. Check the terminal before repeating any command.", systemImage: "wifi.slash")
                    .font(.footnote)
                    .foregroundStyle(ConvokeStyle.attention)
                    .padding()
                Button("Refresh session") { Task { await refresh(reset: true) } }
                    .disabled(reading || writing)
            }
            if let terminal, let id = terminal.id {
                terminalHeader(terminal)
                console
                if terminal.status == "open" {
                    inputBar
                        .disabled(failed || phase != .active)
                }
                if let port = terminal.previewPort {
                    Button {
                        focused = false
                        previewing = true
                    } label: {
                        Label("Preview localhost on port \(String(port))", systemImage: "globe")
                            .frame(maxWidth: .infinity, minHeight: 44)
                    }
                    .disabled(failed || terminal.status != "open")
                    .sheet(isPresented: $previewing) {
                        PhonePortPreview(bridge: bridge, chatID: chatID, id: id, port: port)
                    }
                }
            } else if terminal?.status == "closed", !failed {
                ContentUnavailableView {
                    Label("Project terminal", systemImage: "terminal")
                } description: {
                    Text("Run commands directly on this computer in the chat’s project folder. Sessions close after 10 minutes without a connection.")
                } actions: {
                    Button("Start terminal") { perform("open") }
                        .buttonStyle(.borderedProminent)
                        .disabled(writing || phase != .active)
                }
            } else if !failed {
                ProgressView("Checking terminal…").frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .privacySensitive()
        .navigationTitle("Terminal")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            if terminal?.id != nil {
                ToolbarItem(placement: .cancellationAction) {
                    Button("End", role: .destructive) { confirmClose = true }.disabled(writing)
                }
            }
        }
        .confirmationDialog("End the terminal and stop its running command?",
                            isPresented: $confirmClose, titleVisibility: .visible) {
            Button("End terminal", role: .destructive) { perform("close") }
            Button("Cancel", role: .cancel) {}
        }
        .task(id: phase == .active) {
            guard phase == .active else { return }
            while !Task.isCancelled {
                if !failed, terminal == nil || terminal?.status == "open" { await refresh() }
                do { try await Task.sleep(for: .milliseconds(previewing ? 3000 : 650)) }
                catch { break }
            }
        }
        .onChange(of: phase) { _, next in
            if next == .background { previewing = false }
        }
    }

    private func terminalHeader(_ state: TerminalResponse) -> some View {
        HStack {
            Label(state.title ?? "Shell", systemImage: "terminal.fill")
            Spacer()
            if state.status == "open" {
                if truncated { Text("Earlier output trimmed") }
                else { Text("Connected") }
            } else {
                Text(state.exitCode.map { "Exited (\($0))" } ?? "Exited")
            }
        }
        .font(.caption.weight(.medium))
        .foregroundStyle(ConvokeStyle.muted)
        .padding(.horizontal)
        .padding(.vertical, 8)
    }

    private var console: some View {
        ScrollViewReader { proxy in
            ScrollView([.vertical, .horizontal]) {
                VStack(alignment: .leading, spacing: 0) {
                    Text(verbatim: transcript)
                        .font(.system(size: 13, design: .monospaced))
                        .foregroundStyle(.white)
                        .textSelection(.enabled)
                        .fixedSize()
                    Color.clear.frame(width: 2, height: 6).id("prompt")
                        .onAppear { following = true }.onDisappear { following = false }
                }
                .padding(10)
            }
            .defaultScrollAnchor(.bottomLeading)
            .background(Color(white: 0.055))
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: transcript) {
                if following { proxy.scrollTo("prompt", anchor: .bottomLeading) }
            }
            .overlay(alignment: .bottomTrailing) {
                if !following {
                    Button {
                        proxy.scrollTo("prompt", anchor: .bottomLeading)
                    } label: {
                        Image(systemName: "arrow.down").frame(width: 44, height: 44)
                            .background(.regularMaterial, in: Circle())
                    }
                    .accessibilityLabel("Latest terminal output")
                    .padding()
                }
            }
        }
    }

    private var inputBar: some View {
        VStack(spacing: 0) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 5) {
                    key("Esc", "\u{1b}")
                    key("Tab", "\t")
                    key("⌃C", "\u{03}", flush: false)
                    key("⌃D", "\u{04}")
                    key("↑", "\u{1b}[A")
                    key("↓", "\u{1b}[B")
                    key("←", "\u{1b}[D")
                    key("→", "\u{1b}[C")
                    key("⌫", "\u{7f}")
                    key("⌃L", "\u{0c}")
                }
            }
            HStack(spacing: 6) {
                Button {
                    hiddenInput.toggle()
                    focused = true
                } label: {
                    Image(systemName: hiddenInput ? "eye.slash" : "eye").frame(width: 44, height: 44)
                }
                .accessibilityLabel(hiddenInput ? "Show input" : "Hide input")
                Group {
                    if hiddenInput { SecureField("Hidden input", text: $draft) }
                    else { TextField("Command", text: $draft) }
                }
                .font(.system(.body, design: .monospaced))
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .focused($focused)
                .onSubmit { submit("\r") }
                Button { submit("\r") } label: {
                    Image(systemName: "return").frame(width: 44, height: 44)
                }
                .disabled(writing).accessibilityLabel("Send to terminal")
            }
            if draft.utf8.count > 8000 { Text("Shorten this command to 8 KB.").font(.caption) }
        }
        .padding(.horizontal, 8)
    }

    private func key(_ title: String, _ value: String, flush: Bool = true) -> some View {
        Button { submit(value, flush: flush) } label: {
            Text(verbatim: title).font(.system(.callout, design: .monospaced))
                .frame(minWidth: 44, minHeight: 44)
                .background(ConvokeStyle.panel, in: RoundedRectangle(cornerRadius: 10))
        }
    }

    private func submit(_ suffix: String, flush: Bool = true) {
        guard !writing, !failed, terminal?.status == "open", phase == .active else { return }
        let text = flush ? draft + suffix : suffix
        guard !flush || (draft.utf8.count <= 8000 && !draft.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)) else { return }
        draft = ""
        following = true
        perform("input", text: text)
    }

    private func perform(_ action: String, text: String? = nil) {
        guard !writing else { return }
        writing = true
        Task {
            defer { writing = false }
            while reading {
                do { try await Task.sleep(for: .milliseconds(30)) } catch { return }
            }
            guard phase == .active, !failed || action == "close" else { return }
            await exchange(action, text: text)
        }
    }

    private func refresh(reset: Bool = false) async {
        guard !reading, !writing else { return }
        reading = true
        defer { reading = false }
        await exchange(reset || terminal?.id == nil ? "status" : "read")
    }

    private func exchange(_ action: String, text: String? = nil) async {
        let reset = action == "status" || action == "open"
        let request = TerminalRequest(id: reset ? nil : terminal?.id,
                                      offset: reset ? nil : terminal?.nextOffset,
                                      sequence: text == nil ? nil : (terminal?.sequence ?? 0) + 1,
                                      text: text)
        do {
            let next: TerminalResponse = try await bridge.workbench("terminal", action: action,
                                                                    chatID: chatID, input: request)
            guard !Task.isCancelled else { return }
            if next.id != terminal?.id {
                draft = ""
                previewing = false
                hiddenInput = false
            }
            if reset || next.id == nil || next.truncated == true {
                screen = PhoneTerminalScreen()
                transcript = ""
                truncated = next.truncated == true
            }
            if let output = next.output, !output.isEmpty {
                screen.write(output)
                transcript = screen.text
            }
            terminal = next
            failed = false
        } catch {
            if !Task.isCancelled { failed = true; previewing = false }
        }
    }
}
