import ConvokeDomain
import SwiftUI

struct ComposerModelControls: View {
    let session: ChatSession
    let current: ChatSession.Transcript
    let chatID: String
    @State private var sheet: SettingsSheet?
    @State private var opening: Task<Void, Never>?

    private enum SettingsSheet: String, Identifiable {
        case model, permissions
        var id: Self { self }
    }

    var body: some View {
        if let client = session.management {
            HStack(spacing: 2) {
                Button {
                    present(.model)
                } label: {
                    HStack(spacing: 4) {
                        Text(current.model ?? "Model")
                            .font(.subheadline.weight(.semibold))
                            .lineLimit(1)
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

                Button {
                    present(.permissions)
                } label: {
                    Image(systemName: "shield.lefthalf.filled")
                        .font(.body.weight(.medium))
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("Computer access")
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
            .onDisappear { opening?.cancel() }
        }
    }

    private func present(_ destination: SettingsSheet) {
        guard opening == nil, sheet == nil else { return }
        opening = Task { @MainActor in
            defer { opening = nil }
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
