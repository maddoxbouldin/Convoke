import ConvokeDomain
import SwiftUI

struct ModelEditor: View {
    let client: any DesktopManagement
    let chatID: String?
    @Binding var draft: ModelSelection?
    let onExpired: @MainActor () -> Void
    var draftLabel: Binding<String?>? = nil
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var search = ""
    @State private var collapsed: Set<String> = []
    @State private var expanded: RowID?
    @State private var speed: String?

    private struct RowID: Hashable {
        let provider, model: String
    }

    var body: some View {
        ManagementForm(client: client, poll: false, onExpired: onExpired,
                       load: { try await client.catalog(chatID: chatID) }) { catalog, monitor in
            VStack(spacing: 0) {
                if catalog.providers.reduce(0, { $0 + $1.models.count }) > 7 {
                    searchBar
                }
                choices(catalog, monitor: monitor)
                Text("Selecting a model can affect provider charges.")
                    .font(.footnote)
                    .foregroundStyle(ConvokeStyle.muted)
                    .padding(.vertical, 10)
            }
            .interactiveDismissDisabled(monitor.sending)
        }
        .navigationTitle("Select model")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var searchBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(ConvokeStyle.muted)
            TextField("Search models or providers", text: $search)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
            if !search.isEmpty {
                Button("Clear", systemImage: "xmark.circle.fill") { search = "" }
                    .labelStyle(.iconOnly)
                    .foregroundStyle(ConvokeStyle.muted)
                    .frame(width: 44, height: 44)
            }
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 44)
        .background(ConvokeStyle.panel, in: Capsule())
        .padding(.horizontal, 20)
        .padding(.vertical, 6)
    }

    private func choices(_ catalog: ModelCatalog, monitor: ManagementMonitor<ModelCatalog>) -> some View {
        let filter = search.trimmingCharacters(in: .whitespacesAndNewlines)
        let selected = chatID == nil ? draft : catalog.selection
        let providers = catalog.providers.compactMap { provider -> ModelProvider? in
            let matches = provider.models.filter { model in
                filter.isEmpty || [model.label, model.id, provider.label].contains { $0.localizedStandardContains(filter) }
            }
            return matches.isEmpty ? nil : ModelProvider(id: provider.id, label: provider.label, models: matches)
        }
        return ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 4) {
                    if chatID == nil && filter.isEmpty {
                        Button {
                            draft = nil
                            draftLabel?.wrappedValue = nil
                            dismiss()
                        } label: {
                            row("Desktop default", checked: selected == nil)
                        }
                    }
                    ForEach(providers) { provider in
                        let hidden = filter.isEmpty && collapsed.contains(provider.id)
                        Button {
                            withAnimation(reduceMotion ? nil : .snappy(duration: 0.2)) {
                                if hidden { collapsed.remove(provider.id) } else { collapsed.insert(provider.id) }
                            }
                        } label: {
                            HStack {
                                Text(verbatim: provider.label)
                                Spacer()
                                Text("\(provider.models.count)").monospacedDigit()
                                if filter.isEmpty {
                                    Image(systemName: hidden ? "chevron.right" : "chevron.down").font(.caption2)
                                }
                            }
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(ConvokeStyle.muted)
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .disabled(!filter.isEmpty)
                        if !hidden {
                            ForEach(provider.models) { model in
                                let key = RowID(provider: provider.id, model: model.id)
                                let checked = selected?.provider == provider.id && selected?.model == model.id
                                modelRow(model, key: key, current: checked ? selected : nil) { choice in
                                    apply(choice, model: model, catalog: catalog, monitor: monitor)
                                }
                                .id(key)
                            }
                        }
                    }
                    if providers.isEmpty {
                        if filter.isEmpty {
                            ContentUnavailableView("No models available", systemImage: "cpu",
                                description: Text("Check your providers in Convoke on your computer."))
                        } else {
                            ContentUnavailableView.search(text: filter)
                        }
                    }
                }
                .buttonStyle(.plain)
                .padding(.horizontal, 20)
                .padding(.vertical, 8)
            }
            .scrollDismissesKeyboard(.immediately)
            .onChange(of: expanded) { _, key in
                if let key {
                    withAnimation(reduceMotion ? nil : .snappy(duration: 0.22)) {
                        proxy.scrollTo(key, anchor: .center)
                    }
                }
            }
        }
    }

    private func row(_ label: String, checked: Bool) -> some View {
        HStack {
            Text(verbatim: label).font(.body.weight(.medium))
            Spacer(minLength: 8)
            if checked { Image(systemName: "checkmark").accessibilityHidden(true) }
        }
        .frame(minHeight: 46)
        .contentShape(Rectangle())
        .accessibilityAddTraits(checked ? .isSelected : [])
    }

    private func modelRow(_ model: ModelOption, key: RowID, current: ModelSelection?,
                          choose: @escaping (ModelSelection) -> Void) -> some View {
        let open = expanded == key
        let hasOptions = !model.modes.isEmpty || !model.serviceTiers.isEmpty
        let mode = current?.reasoningMode ?? model.defaultMode
        func select(_ effort: String?, tier: String?) {
            choose(ModelSelection(provider: key.provider, model: key.model, reasoningMode: effort, serviceTier: tier))
        }
        return VStack(alignment: .leading, spacing: 0) {
            Button {
                if hasOptions {
                    speed = current?.serviceTier ?? model.defaultServiceTier
                    withAnimation(reduceMotion ? nil : .snappy(duration: 0.2)) { expanded = open ? nil : key }
                } else {
                    select(nil, tier: nil)
                }
            } label: {
                HStack {
                    row(model.label, checked: current != nil)
                    if hasOptions {
                        Image(systemName: open ? "chevron.up" : "chevron.down")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(ConvokeStyle.muted)
                    }
                }
                .padding(.horizontal, 12)
                .contentShape(Rectangle())
            }
            if open {
                VStack(alignment: .leading, spacing: 2) {
                    if !model.serviceTiers.isEmpty {
                        HStack {
                            Label("Speed", systemImage: "bolt")
                            Spacer()
                            Picker("Speed", selection: Binding(
                                get: { speed },
                                set: { tier in
                                    if let current {
                                        select(current.reasoningMode, tier: tier)
                                    } else {
                                        speed = tier
                                    }
                                }
                            )) {
                                Text("Default").tag(nil as String?)
                                ForEach(model.serviceTiers) { tier in
                                    Text(verbatim: tier.label).tag(Optional(tier.id))
                                }
                            }
                            .pickerStyle(.menu)
                            .labelsHidden()
                        }
                        .frame(minHeight: 44)
                    }
                    if model.modes.isEmpty {
                        Button("Use this model") { select(nil, tier: speed) }
                            .frame(minHeight: 44)
                    } else {
                        Text("Reasoning").font(.caption.weight(.medium)).foregroundStyle(ConvokeStyle.muted)
                        ForEach(model.modes) { option in
                            Button { select(option.id, tier: speed) } label: {
                                row(option.label, checked: current != nil && mode == option.id)
                            }
                        }
                    }
                }
                .padding(.leading, 26)
                .padding(.trailing, 14)
                .padding(.bottom, 6)
            }
        }
        .background(open || current != nil ? ConvokeStyle.panel : Color.clear, in: RoundedRectangle(cornerRadius: 16))
    }

    private func apply(_ selection: ModelSelection, model: ModelOption, catalog: ModelCatalog,
                       monitor: ManagementMonitor<ModelCatalog>) {
        guard catalog.allows(selection), monitor.ready, !monitor.sending else { return }
        if let chatID {
            guard selection != catalog.selection else { dismiss(); return }
            monitor.submit {
                try await client.changeModel(chatID: chatID, selection: selection, operationID: UUID())
                return "Desktop updated the lead model."
            } accepted: { dismiss() }
        } else {
            draft = selection
            let mode = model.modes.first { $0.id == selection.reasoningMode }?.label
            draftLabel?.wrappedValue = [model.label, mode].compactMap { $0 }.joined(separator: " ")
            dismiss()
        }
    }
}
