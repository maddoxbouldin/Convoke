import SwiftUI
import ConvokeRemote

struct DesktopSettings: View {
    let hub: DeviceHub
    @Environment(\.scenePhase) private var phase
    @Environment(\.dynamicTypeSize) private var textSize
    @State private var pairing: PairDestination?
    @State private var rename: SavedDesktop?
    @State private var newName = ""
    @State private var removing: SavedDesktop?
    @State private var showSetup = false

    private var active: Bool { phase == .active && (hub.session == nil || hub.tab == .devices) }
    private var firstRun: Bool { hub.devices.isEmpty && hub.session == nil }
    private var connectedCount: Int {
        hub.devices.filter { hub.status[$0.id] == .online }.count
    }

    var body: some View {
        GeometryReader { proxy in
            ScrollView {
                VStack(spacing: 24) {
                    if let notice = hub.notice { banner(notice) }
                    if !hub.loaded {
                        ProgressView("Checking devices…")
                    } else if firstRun {
                        onboarding
                    } else {
                        dashboard
                    }
                }
                .frame(maxWidth: 590)
                .padding(.horizontal, 22)
                .padding(.vertical, 22)
                .frame(maxWidth: .infinity, minHeight: proxy.size.height, alignment: firstRun ? .center : .top)
            }
            .refreshable { await hub.refresh() }
        }
        .background(ConvokeStyle.canvas.ignoresSafeArea())
        .foregroundStyle(ConvokeStyle.text)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                HStack(spacing: 6) {
                    ConvokeMark(size: 23)
                    Text("Convoke").font(.headline)
                }
            }
            if !firstRun {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Refresh devices", systemImage: "arrow.clockwise") { Task { await hub.refresh() } }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Add a computer", systemImage: "plus") { pairing = PairDestination() }
                }
            } else {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Setup guide", systemImage: "questionmark.circle") { showSetup = true }
                }
            }
        }
        .sheet(item: $pairing) { destination in
            PairComputer(hub: hub, destination: destination)
                .id(hub.networkRevision)
        }
        .sheet(isPresented: $showSetup) { SetupGuide() }
        .alert("Rename computer", isPresented: Binding(get: { rename != nil }, set: { if !$0 { rename = nil } }),
               presenting: rename) { device in
            TextField("Name", text: $newName)
            Button("Save") { Task { await hub.rename(device, to: newName) } }
                .disabled(newName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            Button("Cancel", role: .cancel) {}
        }
        .confirmationDialog("Forget this computer?", isPresented: Binding(
            get: { removing != nil }, set: { if !$0 { removing = nil } }
        ), titleVisibility: .visible, presenting: removing) { device in
            Button("Forget \(device.name)", role: .destructive) { Task { await hub.forget(device) } }
        } message: { _ in
            Text("This removes the link from this iPhone. To revoke access everywhere, turn off sharing on the computer.")
        }
        .task(id: "\(active)-\(hub.networkRevision)") {
            guard active else { return }
            repeat {
                if !hub.isBusy { await hub.refresh() }
                do { try await Task.sleep(for: .seconds(25)) } catch { return }
            } while !Task.isCancelled
        }
    }

    private var onboarding: some View {
        VStack(spacing: 18) {
            DeviceIllustration().aspectRatio(1.64, contentMode: .fit).frame(maxWidth: 320)
            Text("Your desktop,\nin your pocket")
                .font(.largeTitle.bold()).tracking(-0.7)
                .multilineTextAlignment(.center).accessibilityAddTraits(.isHeader)
            Text("Follow your agents, answer questions, and pick up any shared chat from your iPhone.")
                .multilineTextAlignment(.center)
                .foregroundStyle(ConvokeStyle.muted)
                .frame(maxWidth: 350)
            Button("Set up a lasting connection", systemImage: "arrow.up.right.circle") { showSetup = true }
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(ConvokeStyle.accent)
                .frame(minHeight: 44)
            VStack(spacing: 6) {
                Button { pairing = PairDestination(scan: true) } label: {
                    Label("Scan QR Code", systemImage: "qrcode.viewfinder")
                }
                .buttonStyle(PrimaryAction())
                Button("Paste a link", systemImage: "link") { pairing = PairDestination(paste: true) }
                    .font(.body.weight(.medium)).frame(minHeight: 48)
            }
            .frame(maxWidth: 380)
        }
        .padding(.vertical, 14)
    }

    @ViewBuilder private var dashboard: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Devices").font(.largeTitle.bold()).accessibilityAddTraits(.isHeader)
            if !hub.devices.isEmpty {
                Text("\(connectedCount) of \(hub.devices.count) online")
                    .font(.subheadline).foregroundStyle(ConvokeStyle.muted)
            }
        }.frame(maxWidth: .infinity, alignment: .leading)

        if let current = hub.session {
            PairedDesktop(session: current, hub: hub)
        }
        VStack(spacing: 12) {
            ForEach(hub.devices) { device in
                tile(device)
            }
            if !hub.devices.isEmpty {
                Text("Open Remote to use the controls your computer allows. Messages may use provider credits. For read-only access, use the device menu.")
                    .foregroundStyle(ConvokeStyle.muted)
                    .font(.footnote).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 4)
            }
        }
        .disabled(hub.isBusy)
        VStack(spacing: 10) {
            Button { pairing = PairDestination() } label: {
                Label("Add a computer", systemImage: "plus")
            }.buttonStyle(PrimaryAction())
            Button("Connection guide", systemImage: "questionmark.circle") { showSetup = true }
                .frame(minHeight: 44).font(.subheadline)
        }.disabled(hub.isBusy)
    }

    private func tile(_ device: SavedDesktop) -> some View {
        let state = hub.status[device.id] ?? .checking
        let progress = hub.opening == device.id
        let isLaptop = device.name.range(of: "book|laptop|notebook", options: [.regularExpression, .caseInsensitive]) != nil
        let action = state == .needsLink ? "Pair again" : "Open Remote"
        return VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .center, spacing: 12) {
                Image(systemName: isLaptop ? "laptopcomputer" : "desktopcomputer")
                    .font(.system(size: 25, weight: .medium)).frame(width: 50, height: 50)
                    .background(ConvokeStyle.raised, in: RoundedRectangle(cornerRadius: 15))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 5) {
                    Text(verbatim: device.name).font(.headline).lineLimit(2)
                    HStack(spacing: 6) {
                        if state == .checking { ProgressView().controlSize(.mini) }
                        else {
                            Circle().fill(state == .online ? ConvokeStyle.online :
                                            state == .needsLink ? ConvokeStyle.attention : ConvokeStyle.muted)
                                .frame(width: 8, height: 8)
                        }
                        Text(state.label).font(.subheadline)
                            .foregroundStyle(state == .online ? ConvokeStyle.online : ConvokeStyle.muted)
                    }
                }
                .accessibilityElement(children: .combine)
                Spacer(minLength: 0)
                Menu {
                    Button("View read-only", systemImage: "eye") { Task { await hub.open(device, controls: false) } }
                        .disabled(state == .needsLink)
                    Button("Rename", systemImage: "pencil") { newName = device.name; rename = device }
                    Button("Replace link", systemImage: "qrcode") { pairing = PairDestination(replacing: device) }
                    Button("Forget device", systemImage: "trash", role: .destructive) { removing = device }
                } label: {
                    Image(systemName: "ellipsis").frame(width: 44, height: 44).contentShape(Rectangle())
                }
                .accessibilityLabel("Manage \(device.name)")
            }
            if state == .offline {
                Text("Wake the computer and check that Convoke and Tailscale are running.")
                    .font(.subheadline).foregroundStyle(ConvokeStyle.muted)
            }
            let layout = textSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout())
            layout {
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: device.origin.host ?? "").font(.caption).lineLimit(2).privacySensitive()
                    if state == .offline, let seen = hub.lastSeen[device.id] {
                        Text("Last online \(seen, style: .relative) ago").font(.caption)
                    }
                }
                .foregroundStyle(ConvokeStyle.muted)
                if !textSize.isAccessibilitySize { Spacer(minLength: 6) }
                Button {
                    if state == .needsLink { pairing = PairDestination(replacing: device) }
                    else { Task { await hub.open(device, controls: true) } }
                } label: {
                    HStack(spacing: 5) {
                        if progress { ProgressView().controlSize(.small) }
                        Text(progress ? "Opening…" : action)
                        if !progress { Image(systemName: "arrow.right").font(.caption) }
                    }
                    .font(.subheadline.weight(.semibold))
                    .padding(.horizontal, 14).frame(minHeight: 44)
                    .background(ConvokeStyle.raised, in: Capsule())
                }.buttonStyle(.plain)
            }
        }
        .padding(16)
        .background(ConvokeStyle.panel, in: RoundedRectangle(cornerRadius: 22))
        .overlay { RoundedRectangle(cornerRadius: 22).stroke(ConvokeStyle.line).allowsHitTesting(false) }
    }

    private func banner(_ text: String) -> some View {
        HStack(alignment: .top) {
            Text(text).font(.subheadline).frame(maxWidth: .infinity, alignment: .leading)
            Button("Dismiss", systemImage: "xmark") { hub.notice = nil }.labelStyle(.iconOnly)
        }
        .padding().background(ConvokeStyle.attention.opacity(0.12), in: RoundedRectangle(cornerRadius: 16))
    }
}
