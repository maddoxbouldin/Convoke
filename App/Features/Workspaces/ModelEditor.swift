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
            let initial = draft ?? catalog.selection
            let selected = choice ?? initial
            let provider = catalog.providers.first { $0.id == selected?.provider }
            let model = provider?.models.first { $0.id == selected?.model }
            if catalog.providers.isEmpty {
                Text("No models available. Check providers on your desktop.")
            } else {
                Section("Lead agent") {
                    Picker("Provider", selection: Binding(
                        get: { provider?.id },
                        set: { id in
                            guard let item = catalog.providers.first(where: { $0.id == id }),
                                  let first = item.models.first else { return }
                            choice = ModelSelection(provider: item.id, model: first.id, reasoningMode: first.defaultMode)
                        }
                    )) {
                        if provider == nil { Text("Choose provider").tag(nil as String?) }
                        ForEach(catalog.providers) { Text(verbatim: $0.label).tag(Optional($0.id)).disabled($0.models.isEmpty) }
                    }
                    if let provider {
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
                        if let model, !model.modes.isEmpty {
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
                if let selected, catalog.allows(selected) {
                    Section {
                        Button(chatID == nil ? "Use for New Chat" : "Apply to Lead Agent") {
                            if let chatID {
                                monitor.submit {
                                    try await client.changeModel(chatID: chatID, selection: selected, operationID: UUID())
                                    return "Desktop updated the lead model."
                                }
                            } else {
                                draft = selected
                                dismiss()
                            }
                        }
                    } footer: {
                        Text("Model choice can affect provider charges.")
                    }
                } else {
                    Text("Choose an available provider, model and reasoning mode.")
                }
            }
        }
        .navigationTitle("Model")
    }
}
