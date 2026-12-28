import SwiftUI
import ConvokeRemote

struct PairDestination: Identifiable {
    let id = UUID()
    var scan = false
    var paste = false
    var replacing: SavedDesktop?
}

struct PairComputer: View {
    let hub: DeviceHub
    let destination: PairDestination
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @State private var input = ""
    @State private var flow = PairingFlow()
    @State private var remember = true
    @State private var name = ""
    @State private var scanning = false
    @State private var hasStarted = false
    @State private var showingGuide = false
    @State private var issue: String?
    @FocusState private var typingLink: Bool

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    if let message = issue ?? flow.failure {
                        Label(message, systemImage: "exclamationmark.circle")
                            .font(.subheadline).foregroundStyle(ConvokeStyle.attention)
                            .accessibilityIdentifier("pairing-error")
                    }
                    if let invite = flow.invite { review(invite).disabled(flow.attempt != nil) }
                    else { entry }
                }
                .frame(maxWidth: 520)
                .padding(22)
                .frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(ConvokeStyle.canvas.ignoresSafeArea())
            .navigationTitle(flow.invite == nil ? (destination.replacing == nil ? "Add a computer" : "Replace link") : "Review connection")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        hub.cancelOpening()
                        dismiss()
                    }.disabled(hub.saving)
                }
            }
            .sheet(isPresented: $scanning) {
                InvitationScanner { value in
                    guard scanning, phase == .active else { return }
                    reviewInput(value)
                }
            }
            .sheet(isPresented: $showingGuide) { SetupGuide() }
            .onAppear {
                guard !hasStarted else { return }
                hasStarted = true
                scanning = destination.scan
                typingLink = destination.paste
            }
            .task(id: flow.attempt?.id) {
                guard let attempt = flow.attempt else { return }
                do {
                    try await hub.pair(attempt, name: name, remember: !attempt.invite.isLAN && remember,
                                       replacing: destination.replacing?.id)
                    if !Task.isCancelled { dismiss() }
                } catch {
                    guard !Task.isCancelled, flow.attempt?.id == attempt.id else { return }
                    flow.failed(error, id: attempt.id)
                    switch error as? DesktopConnectionError {
                    case .storage: issue = "Couldn’t save this computer in Keychain. Unlock your iPhone and try again."
                    case .duplicate: issue = "This link belongs to another saved computer. Choose that device instead."
                    default: break
                    }
                }
            }
            .onChange(of: phase) { _, value in
                if value == .background {
                    hub.cancelOpening()
                    scanning = false
                    input = ""
                    flow = PairingFlow()
                }
            }
        }
        .interactiveDismissDisabled(flow.attempt != nil)
        .presentationDragIndicator(.visible)
    }

    @ViewBuilder private var entry: some View {
        Image(systemName: "qrcode.viewfinder")
            .font(.system(size: 42, weight: .medium))
            .frame(width: 76, height: 76)
            .background(ConvokeStyle.raised, in: RoundedRectangle(cornerRadius: 22))
            .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 9) {
            Text("Get the code on your computer").font(.title2.bold())
            Text("Open Convoke → Settings → Remote Control and turn on Allow phone access.")
                .foregroundStyle(ConvokeStyle.muted)
            Button("How to stay connected", systemImage: "questionmark.circle") { showingGuide = true }
                .font(.subheadline.weight(.medium)).frame(minHeight: 44)
        }
        Button {
            typingLink = false
            input = ""
            scanning = true
        } label: { Label("Scan QR Code", systemImage: "camera") }
        .buttonStyle(PrimaryAction())
        HStack { Divider().frame(height: 1).frame(maxWidth: .infinity).background(ConvokeStyle.line)
            Text("or").font(.footnote).foregroundStyle(ConvokeStyle.muted)
            Divider().frame(height: 1).frame(maxWidth: .infinity).background(ConvokeStyle.line) }
        VStack(alignment: .leading, spacing: 10) {
            Text("Paste a link").font(.headline)
            SecureField("Desktop invitation link", text: $input)
                .accessibilityIdentifier("desktop-invitation")
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .focused($typingLink)
                .submitLabel(.continue)
                .onSubmit { reviewInput(input) }
                .padding(16).background(ConvokeStyle.raised, in: RoundedRectangle(cornerRadius: 16))
            Button("Review Invitation") { reviewInput(input) }
                .frame(maxWidth: .infinity, minHeight: 48).font(.body.weight(.semibold))
                .disabled(input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
    }

    private func reviewInput(_ value: String) {
        typingLink = false
        issue = nil
        flow.review(value)
        input = ""
        guard let invite = flow.invite else { return }
        if destination.replacing != nil && invite.isLAN {
            flow = PairingFlow()
            issue = "Choose a Tailscale or Internet link to replace a saved computer. Add a computer for a local session."
            return
        }
        remember = !invite.isLAN
        name = destination.replacing?.name ?? (invite.isPrivateNetwork ?
            invite.origin.host?.components(separatedBy: ".").first ?? "" : "")
    }

    @ViewBuilder private func review(_ invite: DesktopInvite) -> some View {
        let connection = invite.isPrivateNetwork ? "Tailscale" : (invite.isLAN ? "Local network" : "Internet")
        VStack(alignment: .leading, spacing: 10) {
            Label(connection, systemImage: invite.isLAN ? "wifi" : "lock.shield").font(.headline)
            Text(verbatim: invite.origin.absoluteString).font(.callout.monospaced())
                .fixedSize(horizontal: false, vertical: true).privacySensitive()
            Text("Only connect if this address matches the one on your computer.")
                .font(.subheadline).foregroundStyle(ConvokeStyle.muted)
        }
        .padding(18).frame(maxWidth: .infinity, alignment: .leading)
        .background(ConvokeStyle.raised, in: RoundedRectangle(cornerRadius: 20))

        if !invite.isLAN {
            if destination.replacing == nil {
                Toggle("Remember this desktop", isOn: $remember)
            }
            if remember {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Device name").font(.subheadline.weight(.medium))
                    TextField("My laptop", text: $name)
                        .padding(14).background(ConvokeStyle.raised, in: RoundedRectangle(cornerRadius: 14))
                    Text(invite.isPrivateNetwork ?
                         "The private link stays in Keychain on this iPhone. Turn on Resume private access on the desktop to reconnect after it restarts." :
                         "The link stays in Keychain on this iPhone. It runs through Cloudflare, which can see its contents, and changes when the computer restarts sharing. Then scan the new code with Replace link.")
                        .font(.footnote).foregroundStyle(ConvokeStyle.muted)
                    Text("This iPhone keeps text drafts and Outbox for saved computers. Replacing a saved link clears both.")
                        .font(.footnote).foregroundStyle(ConvokeStyle.muted)
                }
            }
        } else {
            Text("Local traffic is unencrypted. People on this network could read your chats and link. Access is read-only and ends when you leave or change networks.")
                .font(.subheadline).foregroundStyle(ConvokeStyle.muted)
        }
        if flow.canRequestActions {
            VStack(alignment: .leading, spacing: 8) {
                Toggle("Enable desktop controls", isOn: $flow.requestActions)
                Text("Send messages and review approvals your computer allows. Messages can use paid credits. Leave off for read-only access.")
                    .font(.footnote).foregroundStyle(ConvokeStyle.muted)
            }
        }
        if flow.attempt != nil {
            ProgressView(hub.saving ? "Saving device…" : "Connecting…").frame(maxWidth: .infinity, minHeight: 52)
        } else {
            Button(invite.isLAN ? "Trust Network and Connect" : flow.requestActions ? "Open chats" : "Connect read-only") {
                flow.confirm(trustedLAN: invite.isLAN)
            }
            .buttonStyle(PrimaryAction())
        }
    }
}

struct SetupGuide: View {
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    DeviceIllustration().aspectRatio(1.64, contentMode: .fit).frame(maxWidth: 240)
                        .frame(maxWidth: .infinity)
                    Text("Pair once with Tailscale").font(.title.bold())
                    step("1", "Join your private network", "Sign in to the same Tailscale network on your iPhone and computer.")
                    step("2", "Keep the link available", "On your computer, open Convoke → Settings → Remote Control. Choose Tailscale, turn on Resume private access, then Allow phone access.")
                    step("3", "Name this device", "Scan the code and leave Remember this desktop on. Add each computer the same way.")
                    Divider()
                    Text("Keep your computer awake with Convoke running. If it goes offline, this iPhone checks again when you return. Desktop permissions reset when the desktop app restarts.")
                        .foregroundStyle(ConvokeStyle.muted).font(.subheadline)
                    Text("Without Tailscale, choose Internet on desktop. The computer is still saved, but you scan a new code after it restarts sharing. A local Wi-Fi link gives read-only access and is not saved.")
                        .foregroundStyle(ConvokeStyle.muted).font(.subheadline)
                }.frame(maxWidth: 510).padding(24)
            }
            .background(ConvokeStyle.canvas.ignoresSafeArea())
            .navigationTitle("Connection guide").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
    }

    private func step(_ number: String, _ title: String, _ explanation: String) -> some View {
        HStack(alignment: .top, spacing: 14) {
            Text(number).font(.headline.monospacedDigit()).frame(width: 32, height: 32)
                .background(ConvokeStyle.raised, in: Circle())
            VStack(alignment: .leading, spacing: 5) {
                Text(title).font(.headline)
                Text(explanation).font(.subheadline).foregroundStyle(ConvokeStyle.muted)
            }
        }
    }
}
