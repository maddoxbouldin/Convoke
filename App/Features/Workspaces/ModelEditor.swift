import ConvokeDomain
import SwiftUI

struct ModelEditor: View {
    let client: any DesktopManagement
    let chatID: String?
    @Binding var draft: ModelSelection?
    let onExpired: @MainActor () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var choice: ModelSelection?

    var body: some View {
        ManagementForm(client: client, poll: false, onExpired: onExpired,
                       load: { try await client.catalog(chatID: chatID) }) { catalog, monitor in
            let selected = choice ?? draft ?? catalog.selection
            let provider = catalog.providers.first { $0.id == selected?.provider }
            let model = provider?.models.first { $0.id == selected?.model }

            ManagementPage {
                if catalog.providers.isEmpty {
                    ContentUnavailableView("No models available", systemImage: "cpu",
                                           description: Text("Check your providers in Convoke on your computer."))
                } else {
                    ManagementSection(title: "Lead agent") {
                        modelPicker("Provider") {
                            Picker("Provider", selection: Binding(
                                get: { provider?.id },
                                set: { id in
                                    guard let item = catalog.providers.first(where: { $0.id == id }),
                                          let first = item.models.first else { return }
                                    choice = ModelSelection(provider: item.id, model: first.id, reasoningMode: first.defaultMode)
                                }
                            )) {
                                if provider == nil { Text("Choose provider").tag(nil as String?) }
                                ForEach(catalog.providers) {
                                    Text(verbatim: $0.label).tag(Optional($0.id)).disabled($0.models.isEmpty)
                                }
                            }
                        }

                        if let provider {
                            Divider().padding(.leading, 14)
                            modelPicker("Model") {
                                Picker("Model", selection: Binding(
                                    get: { model?.id },
                                    set: { id in
                                        guard let item = provider.models.first(where: { $0.id == id }) else { return }
                                        choice = ModelSelection(provider: provider.id, model: item.id, reasoningMode: item.defaultMode)
                                    }
                                )) {
                                    if model == nil { Text("Choose model").tag(nil as String?) }
                                    ForEach(provider.models) { Text(verbatim: $0.label).tag(Optional($0.id)) }
                                }
                            }

                            if let model, !model.modes.isEmpty {
                                Divider().padding(.leading, 14)
                                modelPicker("Reasoning") {
                                    Picker("Reasoning", selection: Binding(
                                        get: { selected?.reasoningMode },
                                        set: { choice = ModelSelection(provider: provider.id, model: model.id, reasoningMode: $0) }
                                    )) {
                                        Text("Default").tag(nil as String?)
                                        ForEach(model.modes) { Text(verbatim: $0.label).tag(Optional($0.id)) }
                                    }
                                }
                            }
                        }
                    }

                    if let selected, catalog.allows(selected) {
                        VStack(alignment: .leading, spacing: 10) {
                            Button {
                                if let chatID {
                                    monitor.submit {
                                        try await client.changeModel(chatID: chatID, selection: selected, operationID: UUID())
                                        return "Desktop updated the lead model."
                                    }
                                } else {
                                    draft = selected
                                    dismiss()
                                }
                            } label: {
                                Text(chatID == nil ? "Use for New Chat" : "Apply to Lead Agent")
                                    .font(.body.weight(.semibold))
                                    .padding(.vertical, 7)
                                    .frame(maxWidth: .infinity, minHeight: 44)
                            }
                            .buttonStyle(.borderedProminent)

                            Text("Model choice can affect provider charges.")
                                .font(.footnote)
                                .foregroundStyle(ConvokeStyle.muted)
                        }
                    } else {
                        ManagementHint(title: "Choose an available provider and model.")
                    }
                }
            }
        }
        .navigationTitle("Model")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func modelPicker<Content: View>(_ title: LocalizedStringKey, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.subheadline.weight(.medium)).accessibilityHidden(true)
            content()
                .labelsHidden()
                .pickerStyle(.menu)
                .frame(minHeight: 44, alignment: .leading)
        }
        .padding(.horizontal, 14)
        .padding(.top, 12)
        .padding(.bottom, 4)
    }
}
