import ConvokeDomain
import SwiftUI

struct ComposerModelControls: View {
    let session: ChatSession
    let current: ChatSession.Transcript
    let chatID: String
    var request: Binding<SettingsSheet?> = .constant(nil)
    @State private var sheet: SettingsSheet?
    @State private var opening: Task<Void, Never>?
    @State private var pending: SettingsSheet?

    enum SettingsSheet: String, Identifiable {
        case model, permissions
        var id: Self { self }
    }

    private var modelLabel: String {
        let parts = (current.model ?? "Model").components(separatedBy: " · ")
        return (parts.count >= 3 ? Array(parts.suffix(2)) : parts).joined(separator: " ")
    }

    var body: some View {
        if let client = session.management {
            HStack(spacing: 2) {
                Button {
                    present(.model)
                } label: {
                    HStack(spacing: 4) {
                        Text(verbatim: modelLabel)
                            .font(.subheadline.weight(.semibold))
                            .lineLimit(1)
                            .minimumScaleFactor(0.78)
                        if current.canChangeModel {
                            Image(systemName: "chevron.down")
                                .font(.caption2.weight(.semibold))
                        }
                    }
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
                }
                .accessibilityLabel("Model")
                .accessibilityValue(current.model ?? "Desktop default")
                .disabled(!current.canChangeModel)
                .overlay { if pending == .model { loading } }

                Button {
                    present(.permissions)
                } label: {
                    Image(systemName: "shield.lefthalf.filled")
                        .foregroundStyle(ConvokeStyle.attention)
                        .font(.body.weight(.medium))
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("Computer access")
                .overlay { if pending == .permissions { loading } }
            }
            .buttonStyle(.plain)
            .disabled(opening != nil)
            .sheet(item: $sheet, onDismiss: { session.endComposerSettings(in: chatID) }) { destination in
                NavigationStack {
                    switch destination {
                    case .model:
                        ModelEditor(client: client, chatID: chatID, draft: .constant(nil), onExpired: session.onExpired)
                    case .permissions:
                        RunAccessSheet(client: client, chatID: chatID, onExpired: session.onExpired)
                    }
                }
                .presentationDragIndicator(.visible)
                .presentationDetents([.fraction(0.65), .large])
            }
            .onChange(of: request.wrappedValue) { _, destination in
                guard let destination else { return }
                request.wrappedValue = nil
                guard destination != .model || current.canChangeModel else { return }
                present(destination)
            }
            .onDisappear { opening?.cancel() }
        }
    }

    private var loading: some View {
        ProgressView().controlSize(.small)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(.regularMaterial, in: Capsule())
            .allowsHitTesting(false)
    }

    private func present(_ destination: SettingsSheet) {
        guard opening == nil, sheet == nil else { return }
        pending = destination
        opening = Task { @MainActor in
            defer { opening = nil; pending = nil }
            guard await session.beginComposerSettings(in: chatID) else { return }
            guard !Task.isCancelled else {
                session.endComposerSettings(in: chatID)
                return
            }
            sheet = destination
        }
    }
}

private struct RunAccessSheet: View {
    let client: any DesktopManagement
    let chatID: String
    let onExpired: @MainActor () -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ManagementForm(client: client, onExpired: onExpired, load: {
            let state = try await client.desktopState(chatID: chatID, agentID: nil)
            guard state.detail.summary.id == chatID else { throw ConvokeError.incompatible }
            return state
        }) { state, monitor in
            ManagementPage {
                AccessSection(client: client, chatID: chatID, state: state, monitor: monitor)
            }
            .safeAreaInset(edge: .bottom) {
                Button("Done") { dismiss() }
                    .buttonStyle(PrimaryAction())
                    .padding(.horizontal, 24)
                    .padding(.vertical, 10)
            }
            .interactiveDismissDisabled(monitor.sending)
        }
        .navigationTitle("Permissions")
        .navigationBarTitleDisplayMode(.inline)
    }
}
