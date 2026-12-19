import ConvokeRemote
import SwiftUI

struct DesktopSettings: View {
    @Environment(\.scenePhase) private var phase
    @Binding var desktop: DesktopBridge?
    @Binding var controlSession: Bool
    let onExpired: () -> Void

    @State private var remember = false
    @State private var restoring = false
    @State private var storageFailure = false
    @State private var input = ""
    @State private var flow = PairingFlow()
    @State private var scanning = false
    @AccessibilityFocusState private var failureFocused: Bool

    var body: some View {
        Form {
            if let desktop {
                PairedDesktop(session: desktop, controls: controlSession) { expired in
                    guard self.desktop === desktop else { return }
                    do { try DesktopInvite.forget() } catch { storageFailure = true }
                    self.desktop = nil
                    controlSession = false
                    if expired { onExpired() }
                }
            } else if let invite = flow.invite {
                review(invite)
            } else {
                PairingHero()
                entry
            }
        }
        .navigationTitle(desktop == nil ? "Convoke" : "Settings")
        .alert("Couldn’t update Keychain", isPresented: $storageFailure) {
            Button("OK") {}
        } message: { Text("Replace the link on your desktop to revoke any saved access.") }
        .task {
            guard desktop == nil, flow.invite == nil, input.isEmpty else { return }
            do {
                if let saved = try DesktopInvite.remembered() {
                    remember = true
                    restoring = true
                    flow = PairingFlow(restoring: saved)
                }
            } catch { storageFailure = true }
        }
        .sheet(isPresented: $scanning) {
            InvitationScanner { value in
                guard scanning, phase == .active, desktop == nil else { return }
                flow.review(value)
            }
        }
        .task(id: flow.attempt?.id) {
            if let attempt = flow.attempt { await connect(attempt) }
        }
        .onChange(of: phase) { _, state in
            if state == .background { clear() }
        }
        .onDisappear { clear() }
    }

    @ViewBuilder
    private var entry: some View {
        Section("Pair a desktop") {
            Text("On your Mac or PC, open Convoke Settings → Remote Control. Choose Tailscale for private remote access, Internet for Cloudflare or Local network for Wi-Fi, then turn on Allow phone access.")
            Button("Scan QR Code", systemImage: "qrcode.viewfinder") {
                clear()
                scanning = true
            }
        }
        Section {
            SecureField("Desktop invitation link", text: $input)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .onSubmit(reviewInput)
            Button("Review Invitation", action: reviewInput).disabled(input.isEmpty)
            if let failure = flow.failure {
                Text(failure)
                    .accessibilityFocused($failureFocused)
                    .onAppear { failureFocused = true }
            }
        } header: {
            Text("Or paste a link")
        } footer: {
            Text("Copy the workspace link or use a chat’s Remote Control panel. Anyone with the link can access shared chats. Keep it private.")
        }
    }

    private func reviewInput() {
        flow.review(input)
        input = ""
    }

    private func review(_ invite: DesktopInvite) -> some View {
        Section("Check this address on your desktop") {
            Text(verbatim: invite.origin.absoluteString)
            Text(invite.isLAN
                ? "Local network traffic is unencrypted. Others on this network could read your link and chats. Access is read only and ends when you leave the app or change networks."
                : invite.isPrivateNetwork ? "Check the Tailscale device name. Both devices must be on your private network."
                : "Cloudflare handles this encrypted connection and can see its contents.")
            if flow.canRequestActions {
                Toggle("Enable desktop controls", isOn: $flow.requestActions)
                    .disabled(flow.attempt != nil)
                Text("Controls affect all shared chats. Messages can use paid credits. Desktop permissions determine which actions and approvals you can use.")
                    .font(.footnote)
            }
            if invite.isPrivateNetwork {
                Toggle("Remember this desktop", isOn: $remember).disabled(flow.attempt != nil)
                Text("Reconnects read-only from Keychain when you open Convoke. Disconnect to forget.").font(.footnote)
            } else { Text("Disconnecting or quitting forgets the link.") }
            if flow.attempt != nil {
                ProgressView("Connecting…")
            } else {
                Button(invite.isLAN ? "Trust Network and Connect" : "Connect") {
                    flow.confirm(trustedLAN: invite.isLAN)
                }
            }
            Button("Cancel", role: .cancel, action: clear)
        }
    }

    private func connect(_ attempt: PairingFlow.Attempt) async {
        guard !Task.isCancelled, phase != .background, desktop == nil else { return }
        do {
            let session = try await DesktopBridge.connect(
                attempt.invite, trustedLAN: attempt.invite.isLAN, enableActions: attempt.enableActions
            )
            let capabilities = await session.capabilities
            guard !Task.isCancelled, phase != .background, desktop == nil,
                  attempt.id == flow.attempt?.id else {
                try? await session.disconnect()
                return
            }
            do {
                if remember && attempt.invite.isPrivateNetwork { try attempt.invite.remember() }
                else { try DesktopInvite.forget() }
            } catch { storageFailure = true }
            clear()
            controlSession = capabilities.supports(.sendMessage)
            desktop = session
        } catch {
            guard !Task.isCancelled else { return }
            if restoring {
                switch error as? DesktopConnectionError {
                case .expired, .forbidden, .disconnected: try? DesktopInvite.forget()
                default: break
                }
                restoring = false
            }
            remember = false
            flow.failed(error, id: attempt.id)
        }
    }

    private func clear() {
        input = ""
        remember = false
        restoring = false
        flow = PairingFlow()
        scanning = false
    }
}

private struct PairingHero: View {
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.dynamicTypeSize) private var size
    @State private var pulse = false

    var body: some View {
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout(spacing: 18))
        layout {
            ZStack {
                Circle().fill(.white.opacity(0.12))
                Circle().stroke(.mint.opacity(reduced || !pulse ? 0.65 : 0), lineWidth: 1.5)
                    .scaleEffect(reduced || !pulse ? 0.94 : 1.34)
                    .animation(reduced ? nil : .easeOut(duration: 2.6).repeatForever(autoreverses: false), value: pulse)
                Image(systemName: "desktopcomputer.and.iphone").font(.title2).foregroundStyle(.white, .mint)
            }
            .frame(width: 56, height: 56).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 5) {
                Text("Pair your desktop").font(.title3.bold()).accessibilityAddTraits(.isHeader)
                Text("Scan a code or paste an invitation to open your chats.").font(.subheadline)
            }.fixedSize(horizontal: false, vertical: true)
        }
        .padding(20).frame(maxWidth: .infinity, alignment: .leading)
        .foregroundStyle(.white)
        .background(LinearGradient(colors: [Color(red: 0.02, green: 0.37, blue: 0.39), Color(red: 0.17, green: 0.16, blue: 0.42)], startPoint: .topLeading, endPoint: .bottomTrailing))
        .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
        .listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
        .onAppear { pulse = true }
    }
}
