import ConvokeDomain
import SwiftUI

struct ModelEditor: View {
    let client: any DesktopManagement
    let chatID: String?
    @Binding var draft: ModelSelection?
    let onExpired: @MainActor () -> Void
    var onDraftLabel: ((String?) -> Void)? = nil
    @Environment(\.dismiss) private var dismiss
    @State private var choice: ModelSelection?
    @State private var desktopDefault = false
    @State private var editingOptions = false

    var body: some View {
        ManagementForm(client: client, poll: false, onExpired: onExpired,
                       load: { try await client.catalog(chatID: chatID) }) { catalog, monitor in
            let selected = desktopDefault ? nil : choice ?? (chatID == nil ? draft : catalog.selection)
            let provider = catalog.providers.first { $0.id == selected?.provider }
            let model = provider?.models.first { $0.id == selected?.model }

            VStack(spacing: 0) {
                ScrollView {
                    VStack(alignment: .leading, spacing: 4) {
                        if editingOptions, let selected, let model {
                            Button {
                                editingOptions = false
                            } label: {
                                Label("Choose a different model", systemImage: "chevron.backward")
                                    .font(.subheadline)
                                    .frame(minHeight: 44)
                            }
                            Text(verbatim: model.label)
                                .font(.title2.bold())
                                .padding(.bottom, 12)
                                .accessibilityAddTraits(.isHeader)
                            if !model.modes.isEmpty {
                                optionPicker("Reasoning", options: model.modes.map { ($0.id, $0.label) },
                                             selection: selected.reasoningMode) { mode in
                                    choice = ModelSelection(provider: selected.provider, model: model.id,
                                                            reasoningMode: mode, serviceTier: selected.serviceTier)
                                }
                            }
                            if !model.serviceTiers.isEmpty {
                                optionPicker("Speed", options: model.serviceTiers.map { ($0.id, $0.label) },
                                             selection: selected.serviceTier) { tier in
                                    choice = ModelSelection(provider: selected.provider, model: model.id,
                                                            reasoningMode: selected.reasoningMode, serviceTier: tier)
                                }
                            }
                        } else {
                            if chatID == nil {
                                choiceRow("Desktop default", selected: selected == nil) {
                                    desktopDefault = true
                                    choice = nil
                                }
                            }
                            ForEach(catalog.providers) { provider in
                                if !provider.models.isEmpty && catalog.providers.count > 1 {
                                    Text(verbatim: provider.label)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(ConvokeStyle.muted)
                                        .padding(.top, 14)
                                        .accessibilityAddTraits(.isHeader)
                                }
                                ForEach(provider.models) { model in
                                    let checked = selected?.provider == provider.id && selected?.model == model.id
                                    choiceRow(model.label, selected: checked) {
                                        desktopDefault = false
                                        choice = checked ? selected : ModelSelection(
                                            provider: provider.id, model: model.id,
                                            reasoningMode: model.defaultMode, serviceTier: model.defaultServiceTier
                                        )
                                        editingOptions = !model.modes.isEmpty || !model.serviceTiers.isEmpty
                                    }
                                }
                            }
                            if catalog.providers.allSatisfy({ $0.models.isEmpty }) {
                                ContentUnavailableView("No models available", systemImage: "cpu",
                                    description: Text("Check your providers in Convoke on your computer."))
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 24)
                    .padding(.vertical, 12)
                }

                if let selected, selected != (chatID == nil ? draft : catalog.selection) {
                    Text("Model choice can affect provider charges.")
                        .font(.footnote)
                        .foregroundStyle(ConvokeStyle.muted)
                        .padding(.horizontal, 24)
                }
                Button("Done") {
                    if let chatID, let selected, selected != catalog.selection {
                        monitor.submit {
                            try await client.changeModel(chatID: chatID, selection: selected, operationID: UUID())
                            return "Desktop updated the lead model."
                        } accepted: { dismiss() }
                    } else {
                        if chatID == nil {
                            draft = selected
                            let mode = model?.modes.first { $0.id == selected?.reasoningMode }?.label
                            onDraftLabel?(model.map { [$0.label, mode].compactMap { $0 }.joined(separator: " ") })
                        }
                        dismiss()
                    }
                }
                .buttonStyle(PrimaryAction())
                .disabled(selected.map(catalog.allows) == false || (chatID != nil && selected == nil))
                .padding(.horizontal, 24)
                .padding(.vertical, 10)
            }
            .interactiveDismissDisabled(monitor.sending)
        }
        .navigationTitle(editingOptions ? "Model settings" : "Select model")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func choiceRow(_ label: String, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                Text(verbatim: label).font(.body.weight(.medium))
                Spacer()
                if selected { Image(systemName: "checkmark").accessibilityHidden(true) }
            }
            .frame(minHeight: 48)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func optionPicker(_ title: LocalizedStringKey, options: [(id: String, label: String)],
                              selection: String?, set: @escaping (String?) -> Void) -> some View {
        HStack {
            Text(title)
            Spacer()
            Picker(title, selection: Binding(get: { selection }, set: set)) {
                Text("Default").tag(nil as String?)
                ForEach(options, id: \.id) { option in
                    Text(verbatim: option.label).tag(Optional(option.id))
                }
            }
            .labelsHidden()
            .pickerStyle(.menu)
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 52)
        .background(ConvokeStyle.panel, in: RoundedRectangle(cornerRadius: 14))
    }
}
