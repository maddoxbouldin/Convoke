import SwiftUI
import ConvokeRemote

struct DesktopSettings: View {
    let hub: DeviceHub
    var hasDrafts = false
    @Environment(\.scenePhase) private var phase
    @Environment(\.dynamicTypeSize) private var textSize
    @State private var pairing: PairDestination?
    @State private var rename: SavedDesktop?
    @State private var newName = ""
    @State private var removing: SavedDesktop?
    @State private var pendingChange: SessionChange?
    @State private var showSetup = false

    private enum SessionChange {
        case open(SavedDesktop, controls: Bool)
        case pair(PairDestination)
    }

    private var active: Bool { phase == .active && (hub.session == nil || hub.tab == .devices) }
    private var firstRun: Bool { hub.devices.isEmpty && hub.session == nil }
    private var otherDevices: [SavedDesktop] {
        hub.devices.filter { $0.id != hub.session?.savedID }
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
                .padding(.horizontal, 18)
                .padding(.vertical, 16)
                .frame(maxWidth: .infinity, minHeight: proxy.size.height, alignment: firstRun ? .center : .top)
            }
            .refreshable { await hub.refresh() }
        }
        .background(ConvokeStyle.canvas.ignoresSafeArea())
        .foregroundStyle(ConvokeStyle.text)
        .navigationTitle(firstRun ? "Convoke" : "Devices")
        .navigationBarTitleDisplayMode(firstRun ? .inline : .large)
        .toolbar {
            if firstRun {
                ToolbarItem(placement: .principal) {
                    HStack(spacing: 6) {
                        ConvokeMark(size: 23)
                        Text("Convoke").font(.headline)
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Setup guide", systemImage: "questionmark.circle") { showSetup = true }
                }
            } else {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Refresh devices", systemImage: "arrow.clockwise") { Task { await hub.refresh() } }
                        .disabled(hub.isBusy)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Add a computer", systemImage: "plus") { request(.pair(PairDestination())) }
                        .disabled(hub.isBusy)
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
        } message: { device in
            if hasDrafts && device.id == hub.session?.savedID {
                Text("Forgetting this computer removes its link and discards drafts and unconfirmed sends on this iPhone. To revoke access everywhere, turn off sharing on the computer.")
            } else {
                Text("This removes the link, saved drafts and Outbox for this computer. To revoke access everywhere, turn off sharing on the computer.")
            }
        }
        .confirmationDialog("Leave this session?", isPresented: Binding(
            get: { pendingChange != nil }, set: { if !$0 { pendingChange = nil } }
        ), titleVisibility: .visible, presenting: pendingChange) { change in
            switch change {
            case .open(let device, let controls):
                Button(controls ? "Open chats on \(device.name)" : "View \(device.name) read-only", role: .destructive) {
                    perform(change)
                }
            case .pair:
                Button("Continue to pairing") { perform(change) }
            }
            Button("Cancel", role: .cancel) {}
        } message: { change in
            if case .open(_, controls: true) = change {
                Text("Saved computers keep text drafts and pause Outbox. Temporary drafts, attachments and answers are cleared. Desktop controls can use paid credits.")
            } else {
                Text("Saved computers keep text drafts and pause Outbox. Temporary drafts, attachments and answers are cleared. Replacing a link clears saved drafts and Outbox.")
            }
        }
        .task(id: "\(active)-\(hub.networkRevision)") {
            guard active else { return }
            repeat {
                if !hub.isBusy { await hub.refresh() }
                do { try await Task.sleep(for: .seconds(25)) } catch { return }
            } while !Task.isCancelled
        }
    }

    private func request(_ change: SessionChange) {
        if hasDrafts && hub.session != nil { pendingChange = change }
        else { perform(change) }
    }

    private func perform(_ change: SessionChange) {
        guard !hub.isBusy else { return }
        switch change {
        case .open(let device, let controls):
            Task { await hub.open(device, controls: controls) }
        case .pair(let destination):
            pairing = destination
        }
    }

    private var onboarding: some View {
        VStack(spacing: 20) {
            DeviceIllustration().aspectRatio(1.64, contentMode: .fit).frame(maxWidth: 274)
            VStack(spacing: 10) {
                Text("Connect your computer")
                    .font(.title.bold())
                    .accessibilityAddTraits(.isHeader)
                Text("In Convoke on your computer, open Settings → Remote Control and turn on phone access.")
                    .foregroundStyle(ConvokeStyle.muted)
            }
            .multilineTextAlignment(.center)
            .frame(maxWidth: 350)

            VStack(spacing: 4) {
                Button { pairing = PairDestination(scan: true) } label: {
                    Label("Scan QR Code", systemImage: "qrcode.viewfinder")
                }
                .buttonStyle(PrimaryAction())
                Button { pairing = PairDestination(paste: true) } label: {
                    Label("Paste a link", systemImage: "link")
                        .font(.body.weight(.medium))
                        .frame(maxWidth: .infinity, minHeight: 48)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            .frame(maxWidth: 380)

            Button { showSetup = true } label: {
                Label("Set up a lasting connection", systemImage: "questionmark.circle")
                    .font(.subheadline.weight(.medium))
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
        }
    }

    @ViewBuilder private var dashboard: some View {
        if hub.session == nil && !hub.devices.isEmpty {
            NavigationLink {
                InboxBrowser(hub: hub)
            } label: {
                HStack(spacing: 12) {
                    Image(systemName: "tray")
                        .font(.title3)
                        .frame(width: 38)
                        .foregroundStyle(ConvokeStyle.accent)
                        .accessibilityHidden(true)
                    Text("Inbox").font(.headline)
                    Spacer()
                    Image(systemName: "chevron.forward")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(ConvokeStyle.muted)
                        .accessibilityHidden(true)
                }
                .padding(.horizontal, 16)
                .frame(minHeight: 56)
                .background(ConvokeStyle.panel, in: RoundedRectangle(cornerRadius: 18))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(hub.isBusy)
        }

        if let current = hub.session {
            let saved = hub.devices.first { $0.id == current.savedID }
            VStack(alignment: .leading, spacing: 10) {
                sectionTitle("Current session")
                VStack(alignment: .leading, spacing: 12) {
                    identity(name: saved?.name ?? current.name, host: current.invite.origin.host, saved: saved)
                    if let saved, let state = hub.status[saved.id] {
                        connection(saved, state: state)
                    }
                    PairedDesktop(session: current, hub: hub, hasDrafts: hasDrafts)
                }
                .padding(16)
                .background(ConvokeStyle.panel, in: RoundedRectangle(cornerRadius: 18))
            }
        }

        let devices = otherDevices
        if !devices.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .firstTextBaseline) {
                    sectionTitle(hub.session == nil ? "Saved computers" : "Other computers")
                    if devices.count > 1 {
                        Spacer()
                        let online = devices.filter { hub.status[$0.id] == .online }.count
                        Text("\(online) online")
                            .font(.subheadline)
                            .foregroundStyle(ConvokeStyle.muted)
                            .padding(.trailing, 4)
                    }
                }
                VStack(spacing: 0) {
                    ForEach(devices) { device in
                        if device.id != devices.first?.id { Divider().padding(.leading, 16) }
                        VStack(alignment: .leading, spacing: 8) {
                            identity(name: device.name, host: device.origin.host, saved: device)
                            connection(device, state: hub.status[device.id] ?? .checking)
                            Toggle("Include in Inbox", isOn: Binding(
                                get: { !hub.hiddenFromInbox.contains(device.id) },
                                set: { hub.includeInInbox(device.id, $0) }
                            ))
                            .font(.subheadline)
                            .frame(minHeight: 44)
                            .accessibilityLabel("Include \(device.name) in Inbox")
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 12)
                    }
                }
                .background(ConvokeStyle.panel, in: RoundedRectangle(cornerRadius: 18))
                .disabled(hub.isBusy)
                Text("Opening chats turns on the controls your computer allows. Messages may use paid credits. To browse only, choose View read-only in the device menu.")
                    .font(.footnote)
                    .foregroundStyle(ConvokeStyle.muted)
                    .padding(.horizontal, 4)
            }
        }

        Button { request(.pair(PairDestination())) } label: {
            Label("Add another computer", systemImage: "plus")
        }
        .buttonStyle(PrimaryAction())
        .disabled(hub.isBusy)

        Button { showSetup = true } label: {
            Label("Connection guide", systemImage: "questionmark.circle")
                .font(.subheadline.weight(.medium))
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
    }

    private func sectionTitle(_ title: LocalizedStringKey) -> some View {
        Text(title)
            .font(.headline)
            .padding(.horizontal, 4)
            .accessibilityAddTraits(.isHeader)
    }

    private func identity(name: String, host: String?, saved: SavedDesktop?) -> some View {
        HStack(spacing: 12) {
            if !textSize.isAccessibilitySize {
                Image(systemName: "desktopcomputer")
                    .font(.title3)
                    .frame(width: 38, height: 38)
                    .background(ConvokeStyle.raised, in: RoundedRectangle(cornerRadius: 11))
                    .accessibilityHidden(true)
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: name).font(.body.weight(.semibold))
                if let host, host != name {
                    Text(verbatim: host).font(.caption.monospaced())
                        .foregroundStyle(ConvokeStyle.muted)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .privacySensitive()
            .accessibilityElement(children: .combine)
            if let saved { menu(saved).disabled(hub.isBusy) }
        }
    }

    private func menu(_ device: SavedDesktop) -> some View {
        Menu {
            Button("View read-only", systemImage: "eye") {
                if let current = hub.session, current.savedID == device.id, !current.controls,
                   hub.status[device.id] == .online {
                    hub.tab = .chats
                } else {
                    request(.open(device, controls: false))
                }
            }
            .disabled(hub.status[device.id] == .needsLink)
            Button("Rename", systemImage: "pencil") { newName = device.name; rename = device }
            Button("Replace link", systemImage: "qrcode") { request(.pair(PairDestination(replacing: device))) }
            Button("Forget device", systemImage: "trash", role: .destructive) { removing = device }
        } label: {
            Image(systemName: "ellipsis")
                .foregroundStyle(ConvokeStyle.text)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .accessibilityLabel("Manage \(device.name)")
    }

    @ViewBuilder private func connection(_ device: SavedDesktop, state: DeviceStatus) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) {
                status(state)
                Spacer(minLength: 0)
                openButton(device, state: state)
            }
            VStack(alignment: .leading, spacing: 8) {
                status(state)
                openButton(device, state: state)
            }
        }
        .disabled(hub.isBusy)
        if state == .offline {
            VStack(alignment: .leading, spacing: 4) {
                if let seen = hub.lastSeen[device.id] { Text("Last online \(seen, style: .relative) ago") }
                Text(device.origin.host?.hasSuffix(".ts.net") == true ?
                     "Wake the computer and check that Convoke and Tailscale are running." :
                     "Wake the computer and check Convoke. If it restarted sharing, use … → Replace link and scan the new code.")
            }
            .font(.footnote)
            .foregroundStyle(ConvokeStyle.muted)
        } else if case .delayed(let until) = state {
            Text("Try again after \(until, style: .time).")
                .font(.footnote)
                .foregroundStyle(ConvokeStyle.muted)
        }
    }

    private func status(_ state: DeviceStatus) -> some View {
        HStack(spacing: 6) {
            switch state {
            case .checking: ProgressView().controlSize(.mini).accessibilityHidden(true)
            case .online: Image(systemName: "checkmark.circle.fill").accessibilityHidden(true)
            case .offline: Image(systemName: "wifi.slash").accessibilityHidden(true)
            case .needsLink: Image(systemName: "exclamationmark.circle.fill").accessibilityHidden(true)
            case .delayed: Image(systemName: "clock").accessibilityHidden(true)
            }
            Text(state == .needsLink ? "New link needed" : state.label)
        }
        .font(.subheadline.weight(.medium))
        .foregroundStyle(state == .online ? ConvokeStyle.online :
                         state == .needsLink ? ConvokeStyle.attention : ConvokeStyle.muted)
    }

    @ViewBuilder private func openButton(_ device: SavedDesktop, state: DeviceStatus) -> some View {
        if device.id != hub.session?.savedID || state == .needsLink {
            let progress = hub.opening == device.id
            let action = state == .needsLink ? "Pair again" : "Open chats"
            Button {
                if state == .needsLink { request(.pair(PairDestination(replacing: device))) }
                else { request(.open(device, controls: true)) }
            } label: {
                HStack(spacing: 6) {
                    if progress { ProgressView().controlSize(.small) }
                    Text(progress ? "Opening…" : action)
                    if !progress { Image(systemName: "chevron.forward").font(.caption) }
                }
                .font(.subheadline.weight(.semibold))
                .padding(.horizontal, 14)
                .frame(minHeight: 44)
                .background(ConvokeStyle.raised, in: RoundedRectangle(cornerRadius: 12))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(progress ? "Opening" : action) on \(device.name)")
        }
    }

    private func banner(_ text: String) -> some View {
        HStack(alignment: .center, spacing: 10) {
            Image(systemName: "exclamationmark.circle.fill")
                .foregroundStyle(ConvokeStyle.attention)
                .accessibilityHidden(true)
            Text(text).font(.subheadline).frame(maxWidth: .infinity, alignment: .leading)
            Button { hub.notice = nil } label: {
                Image(systemName: "xmark")
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("Dismiss")
        }
        .padding(.leading, 14)
        .padding(.trailing, 4)
        .padding(.vertical, 6)
        .background(ConvokeStyle.attention.opacity(0.12), in: RoundedRectangle(cornerRadius: 16))
    }
}
